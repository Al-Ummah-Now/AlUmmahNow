/**
 * Every admin-api route the native Admin apps call is one this worker serves (contracts/native-admin-routes.json: Apple,
 * Android and Windows). The apps' own tests compare their calls with a copy of the same file, so a call to a route that
 * does not exist fails on one side or the other. The capture audit was such a call: the apps ignore its 404.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { app } from '../src/index';

const contract = JSON.parse(readFileSync(new URL('../contracts/native-admin-routes.json', import.meta.url), 'utf8')) as Record<string, string[]>;
/** The names of parameters differ; which steps of the path are parameters must not. */
const shape = (route: string) => route.replace(/:[A-Za-z]+(\{[^}]*\})?/g, ':');
const served = new Set(app.routes.filter((r) => r.method !== 'ALL').map((r) => shape(`${r.method} ${r.path}`)));

describe('native Admin apps', () => {
  for (const [name, routes] of Object.entries(contract)) {
    it(`${name}: every route it calls exists`, () => {
      assert.ok(routes.length > 5);
      assert.deepEqual(routes.filter((route) => !served.has(shape(route))), []);
      assert.equal(new Set(routes).size, routes.length, 'listed once');
    });
  }

  it('a route that is only like another one does not count', () => {
    assert.ok(served.has('POST /api/review/audit/capture'));
    assert.ok(!served.has('POST /api/review/audit/recording'));
  });
});
