import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { brandOf, brandScript, pageBrand, pageCopy, pageText, registerTestTenant } from '../src/index.ts';
import { testTenant } from './fixture.ts';

const CONTEXT = Symbol.for('__cloudflare-context__');
const g = globalThis as Record<string | symbol, unknown>;

afterEach(() => {
  delete g[CONTEXT];
  delete g.window;
  delete g.__AUN_BRAND__;
});

test('should be Al Ummah Now outside a request, and write no script for it', () => {
  assert.equal(pageBrand(), brandOf());
  assert.equal(pageText('on {brand}', 'ar'), 'on الأمة الآن');
  assert.equal(brandScript(), null);
});

test('should read the request tenant on the server and tell the browser', () => {
  const remove = registerTestTenant(testTenant());
  try {
    g[CONTEXT] = { env: { [Symbol.for('aun.tenant')]: 'testbrand' } };
    const brand = pageBrand();
    assert.equal(brand.name.en, 'Test Brand');
    const copy = { title: 'Welcome to {brand}' };
    assert.equal(pageCopy(copy, 'en').title, 'Welcome to Test Brand');
    assert.equal(pageCopy(copy, 'en'), pageCopy(copy, 'en'));
    const script = brandScript()!;
    assert.match(script, /^window\.__AUN_BRAND__=\{/);
    assert.doesNotMatch(script, /<\/script/i);

    // The browser reads what the script set
    delete g[CONTEXT];
    g.window = {};
    assert.equal(pageBrand(), brandOf());
    g.__AUN_BRAND__ = JSON.parse(script.slice('window.__AUN_BRAND__='.length, -1));
    assert.equal(pageText('{brand}', 'en'), 'Test Brand');
  } finally {
    remove();
  }
});
