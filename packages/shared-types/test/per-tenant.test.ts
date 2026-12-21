import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { perTenant, tenantCacheKey, tenantMap } from '../src/per-tenant.ts';

const CURRENT = Symbol.for('aun.currentTenant');
const hooks = globalThis as { [key: symbol]: unknown };
const as = (tenant: string | null) => { hooks[CURRENT] = () => tenant; };

afterEach(() => { delete hooks[CURRENT]; });

describe('per-tenant state', () => {
  it('keeps a value for each tenant, made when first read', () => {
    let made = 0;
    const cache = perTenant<number | null>(() => { made++; return null; });
    cache.value = 1;
    as('testbrand');
    assert.equal(cache.value, null);
    cache.value = 2;
    as(null);
    assert.equal(cache.value, 1, 'outside an entry point: Al Ummah Now');
    as('default');
    assert.equal(cache.value, 1);
    assert.equal(made, 1);
  });

  it('a kept undefined is not made again', () => {
    const cache = perTenant<string | undefined>(() => 'first');
    cache.value = undefined;
    assert.equal(cache.value, undefined);
  });

  it('a map acts on the tenant at work: size, clear and iteration too', () => {
    const map = tenantMap<string, number>();
    map.set('a', 1).set('b', 2);
    as('testbrand');
    assert.equal(map.get('a'), undefined);
    map.set('a', 9);
    assert.deepEqual([...map], [['a', 9]]);
    map.clear();
    assert.equal(map.size, 0);
    as('default');
    assert.deepEqual([map.size, map.has('b'), [...map.keys()], [...map.values()], [...map.entries()]], [2, true, ['a', 'b'], [1, 2], [['a', 1], ['b', 2]]]);
    const seen: string[] = [];
    map.forEach((value, key) => seen.push(`${key}${value}`));
    assert.deepEqual(seen, ['a1', 'b2']);
    assert.equal(map.delete('a'), true);
    assert.equal(map.size, 1);
  });

  it("leaves Al Ummah Now's HTTP cache keys as they are", () => {
    const url = 'https://qf-cache.internal/x?b=1';
    assert.equal(tenantCacheKey(url), url);
    as('testbrand');
    assert.equal(tenantCacheKey(url), `${url}&__tenant=testbrand`);
  });
});
