/**
 * Page sizes of admin lists (owner 2026-12-20): every list read takes `limit` / `pageSize` from 1
 * to 100 and refuses anything else with 400 `invalid_request`, never a silent clamp; the endpoints
 * still pick their own default when none is given.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { join } from 'node:path';
import { Hono } from 'hono';
import { PAGE_LIMIT_MAX, pageLimit, pageLimitMiddleware, pageLimitProblem } from '../src/middleware/page-limit';

function app() {
  const a = new Hono();
  a.use('/api/*', pageLimitMiddleware);
  a.get('/api/things', (c) => c.json({ success: true, result: { limit: pageLimit(c.req.query('limit'), 50) } }));
  a.post('/api/things', (c) => c.json({ success: true }));
  return a;
}

describe('page limit', () => {
  it('takes every size from 1 to 100 and defaults when none is given', async () => {
    for (const limit of [1, 10, 25, 50, 51, 99, 100]) {
      const res = await app().request(`/api/things?limit=${limit}`);
      assert.equal(res.status, 200, String(limit));
      assert.equal(((await res.json()) as { result: { limit: number } }).result.limit, limit, 'never clamped below 100');
    }
    assert.equal(((await (await app().request('/api/things')).json()) as { result: { limit: number } }).result.limit, 50);
  });

  it('refuses 0, 101 and up, fractions and text with 400, naming the parameter', async () => {
    for (const query of ['limit=0', 'limit=101', 'limit=500', 'limit=2.5', 'limit=-5', 'limit=ten', 'limit=', 'pageSize=200', 'limit=10&limit=1000']) {
      const res = await app().request(`/api/things?${query}`);
      assert.equal(res.status, 400, query);
      const body = (await res.json()) as { success: boolean; code: string; field: string; max: number };
      assert.deepEqual([body.success, body.code, body.max], [false, 'invalid_request', PAGE_LIMIT_MAX], query);
      assert.equal(body.field, query.startsWith('pageSize') ? 'pageSize' : 'limit');
    }
  });

  it('checks reads only: a write with a limit in its query is not a list', async () => {
    assert.equal((await app().request('/api/things?limit=500', { method: 'POST' })).status, 200);
  });

  it('the parsing alone', () => {
    assert.equal(pageLimitProblem(new URLSearchParams('limit=100&pageSize=10')), null);
    assert.deepEqual(pageLimitProblem(new URLSearchParams('pageSize=0')), { param: 'pageSize', value: '0' });
    assert.equal(pageLimit('100', 20), 100);
    assert.equal(pageLimit(undefined, 20), 20);
    assert.equal(pageLimit('101', 20), 20);
  });

  it('runs on every /api route of the worker, after the passkey check', () => {
    const index = readFileSync(join(__dirname, '../src/index.ts'), 'utf8');
    assert.match(index, /app\.use\('\/api\/\*', pageLimitMiddleware\)/);
    assert.ok(index.indexOf("app.use('/api/*', pageLimitMiddleware)") > index.indexOf("app.use('/api/*', passkeyMiddleware)"));
  });

  it('no router clamps a list size on its own any more', () => {
    const hits = execSync(`grep -rnE "Math\\.min\\([^)]*(limit|pageSize)[^)]*, *(50|100|200)\\)" src || true`, { encoding: 'utf8' }).trim();
    assert.equal(hits, '', hits);
  });
});
