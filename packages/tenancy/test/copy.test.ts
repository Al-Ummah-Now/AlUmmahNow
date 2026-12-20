import assert from 'node:assert/strict';
import { test } from 'node:test';
import { arabicPrefixed, brandCopy, brandOf, brandOfEnv, brandOriginOfEnv, brandText, rebrandSeedText, registerTestTenant } from '../src/index.ts';
import { testTenant } from './fixture.ts';

const ours = brandOf();
const other = testTenant().brand;

test('should fill every brand placeholder and leave the others', () => {
  assert.equal(brandText('Welcome to {brand}, {name}! {count, plural, one {#} other {#}}', ours, 'en'), 'Welcome to Al Ummah Now, {name}! {count, plural, one {#} other {#}}');
  assert.equal(brandText('It’s no longer on {brandNb}.', ours, 'en'), 'It’s no longer on Al\u00a0Ummah\u00a0Now.');
  assert.equal(brandText('{ABrand} admin, {aBrand} link', ours, 'en'), 'An Al Ummah Now admin, an Al Ummah Now link');
  assert.equal(brandText('{ABrand} admin, {aBrand} link', other, 'en'), 'A Test Brand admin, a Test Brand link');
  assert.equal(brandText('{brandSite} {brandShortSite} {brandChannelSites}', ours, 'en'), 'alummahnow.net alummahnow.link alummahnow.org');
  assert.equal(brandText('{brandSite} {brandShortSite} {brandChannelSites}', other, 'en'), 'testbrand.test testbrand.test testbrand.test');
});

test('should join Arabic prefixes to the name', () => {
  assert.equal(brandText('انتهى اتصالك {bBrand}. النشرة البريدية {lBrand}', ours, 'ar'), 'انتهى اتصالك بالأمة الآن. النشرة البريدية للأمة الآن');
  assert.equal(arabicPrefixed('ل', 'علامة اختبار'), 'لعلامة اختبار');
  assert.equal(arabicPrefixed('ب', 'علامة اختبار'), 'بعلامة اختبار');
  assert.equal(arabicPrefixed('ب', 'VideoHat'), 'بـVideoHat');
  assert.equal(arabicPrefixed('ل', 'VideoHat'), 'لـVideoHat');
});

test('should fill a table once per brand, its functions included', () => {
  const copy = { title: '{brand}', rows: [['a', 'on {brand}']], intro: (n: string) => `${n} on {brand}` };
  const a = brandCopy(copy, ours, 'en');
  const b = brandCopy(copy, other, 'en');
  assert.equal(a, brandCopy(copy, ours, 'en'));
  assert.deepEqual([a.title, a.rows[0]![1], a.intro('x')], ['Al Ummah Now', 'on Al Ummah Now', 'x on Al Ummah Now']);
  assert.deepEqual([b.title, b.rows[0]![1], b.intro('x')], ['Test Brand', 'on Test Brand', 'x on Test Brand']);
  assert.equal(brandCopy(copy, ours, 'ar').title, 'الأمة الآن');
});

test('should read the brand from env and refuse an unknown tenant', () => {
  const remove = registerTestTenant(testTenant());
  assert.equal(brandOfEnv({}), ours);
  assert.equal(brandOfEnv({ [Symbol.for('aun.tenant')]: 'testbrand' }).name.en, 'Test Brand');
  assert.equal(brandOriginOfEnv({ ENVIRONMENT: 'staging' }, 'web'), 'https://videos.stage.alummahnow.net');
  assert.equal(brandOriginOfEnv({ [Symbol.for('aun.tenant')]: 'testbrand' }, 'www'), null);
  remove();
  assert.throws(() => brandOfEnv({ [Symbol.for('aun.tenant')]: 'testbrand' }), /Unknown tenant/);
});

test('should put the brand in text a shared migration seeded', () => {
  assert.equal(rebrandSeedText('An Al Ummah Now admin on Al Ummah Now', other, 'en'), 'A Test Brand admin on Test Brand');
  assert.equal(rebrandSeedText('النشرة البريدية للأمة الآن، في الأمة الآن', other, 'ar'), 'النشرة البريدية لعلامة اختبار، في علامة اختبار');
  assert.equal(rebrandSeedText('An Al Ummah Now admin', ours, 'en'), 'An Al Ummah Now admin');
});
