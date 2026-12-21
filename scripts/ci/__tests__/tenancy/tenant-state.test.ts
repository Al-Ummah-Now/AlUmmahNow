import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { cacheKeysApart, loadTimeEnv, moduleState } from '../../tenant-state.ts';

const unsafe = (code: string, file = 'a.ts') => moduleState(file, code).filter((s) => !s.safe).map((s) => s.name);

describe('module state', () => {
  it('finds what a function changes, however it is written', () => {
    assert.deepEqual(unsafe('let a = 0; export const f = () => { a++; };'), ['a']);
    assert.deepEqual(unsafe('let a: X | null = null; function f() { a ??= g(); }'), ['a']);
    assert.deepEqual(unsafe('const s = { at: 0 }; function f() { s.at = 1; }'), ['s']);
    assert.deepEqual(unsafe('const l: string[] = []; const f = () => l.push(1);'), ['l']);
    assert.deepEqual(unsafe('let a, b; function f() { [a, b] = g(); }'), ['a', 'b']);
    assert.deepEqual(unsafe('const m = new Map(x); class C { f() { delete m.y; m.clear(); } }'), ['m']);
    assert.deepEqual(unsafe('class C { static cached: X | null = null; static readonly LIMIT = 3; }'), ['C.cached']);
  });

  it('finds an empty collection, which another function may be given to fill', () => {
    assert.deepEqual(unsafe('const cache = new WeakMap<object, string>(); const f = (k) => remember(cache, k);'), ['cache']);
  });

  it('leaves constants, tables filled at load, and a function\'s own variables alone', () => {
    assert.deepEqual(unsafe('const A = new Set([1]); const B = { x: 1 }; let c = 1;'), []);
    assert.deepEqual(unsafe('const T = new Map(); fill(T); const f = () => T.get(1);'), []);
    assert.deepEqual(unsafe('const NONE: ReadonlyMap<string, string> = new Map();'), []);
    assert.deepEqual(unsafe('let a = 0; function f(a: number) { a++; } function g() { let a = 1; a = 2; }'), []);
    assert.deepEqual(unsafe('const RE = /x/g; function f() { RE.lastIndex = 0; }'), []);
  });

  it('takes the per-tenant helpers, and a comment only with a reason', () => {
    assert.deepEqual(unsafe('const a = perTenant(() => 0); const m = tenantMap<string, X>(); function f() { a.value = 1; m.set(1, 2); }'), []);
    assert.deepEqual(unsafe('// tenant-safe: set by tests only\nlet a = 0; function f() { a = 1; }'), []);
    assert.deepEqual(unsafe('/** Docs */\n// tenant-safe: code\nlet a = 0; function f() { a = 1; }'), []);
    assert.deepEqual(unsafe('// tenant-safe:\nlet a = 0; function f() { a = 1; }'), ['a']);
    assert.deepEqual(unsafe('// tenant-safe: the first only\nlet a = 0;\nlet b = 0; function f() { a = b = 1; }'), ['b']);
  });

  it('a browser file needs no comment', () => {
    const code = 'let a = 0; function f() { a = 1; }';
    assert.deepEqual(unsafe(`'use client';\n${code}`, 'a.tsx'), []);
    assert.deepEqual(unsafe(`// tenant-safe file: browser only\n${code}`), []);
    assert.deepEqual(unsafe(`const s = "tenant-safe file: no";${code}`), ['a']);
  });
});

describe('HTTP cache keys', () => {
  it('need the tenant or a reason', () => {
    assert.equal(cacheKeysApart('await caches.default.match(url)'), false);
    assert.equal(cacheKeysApart('(globalThis as { caches?: { default?: Cache } }).caches?.default'), false);
    assert.equal(cacheKeysApart('caches.default.match(tenantCacheKey(url))'), true);
    assert.equal(cacheKeysApart('// tenant-safe cache: public URLs\ncaches.default.match(url)'), true);
    assert.equal(cacheKeysApart('const x = caches.get(kv)'), true);
  });
});

describe('process.env at load', () => {
  it('counts a read outside a function only', () => {
    assert.deepEqual(loadTimeEnv('a.ts', "const A = process.env.ADMIN_API_URL || 'x'; const B = { c: process.env['API_URL'] };"), ['ADMIN_API_URL', 'API_URL']);
    assert.deepEqual(loadTimeEnv('a.ts', 'const a = () => process.env.API_URL; const b = process.env.NEXT_PUBLIC_X;'), []);
  });
});

/** Caches a review found shared between brands: each is kept per brand now, and the check fails if one goes back. */
describe('the caches found shared in review', () => {
  const root = new URL('../../../../', import.meta.url);
  const read = (file: string) => readFileSync(new URL(file, root), 'utf8');
  const STATE: [file: string, kept: string, shared: string][] = [
    ['apps/api-videos/src/lib/attestation/service.ts', 'const settingsCache = perTenant<{ at: number; settings: MobileAppsSettings } | null>(() => null);', 'const settingsCache = { value: null as { at: number; settings: MobileAppsSettings } | null };'],
    ['apps/admin-api/src/lib/alert-recipients.ts', 'const cache = perTenant<{ at: number; state: AlertRecipientsState } | null>(() => null);', 'const cache = { value: null as { at: number; state: AlertRecipientsState } | null };'],
    ['apps/web/src/lib/theme/site-theme.ts', 'const lastGood = perTenant<KeptTheme | null>(() => null);', 'const lastGood = { value: null as KeptTheme | null };'],
    ['apps/admin-web/src/lib/site-theme.ts', 'const lastGood = perTenant<{ theme: ActiveSiteTheme; at: number } | null>(() => null);', 'const lastGood = { value: null as { theme: ActiveSiteTheme; at: number } | null };'],
  ];

  for (const [file, kept, shared] of STATE) {
    it(file, () => {
      const text = read(file);
      assert.ok(text.includes(kept), 'kept per brand');
      assert.deepEqual(unsafe(text, file), []);
      assert.notDeepEqual(unsafe(text.replace(kept, shared), file), [], 'shared again: the check fails');
    });
  }

  it('apps/short-links/src/index.ts: the lookup key', () => {
    const file = 'apps/short-links/src/index.ts';
    const text = read(file);
    const keyed = 'return tenantCacheKey(`https://short-links.cache/lookup/${target.kind}/${encodeURIComponent(id)}`);';
    assert.ok(text.includes(keyed));
    assert.equal(cacheKeysApart(text), true);
    assert.equal(cacheKeysApart(text.replace(keyed, 'return `https://short-links.cache/lookup/${target.kind}/${encodeURIComponent(id)}`;')), false);
  });
});
