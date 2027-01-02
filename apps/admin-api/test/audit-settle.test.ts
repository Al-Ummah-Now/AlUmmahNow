/**
 * lib/audit/settle.ts: what becomes of the audit row of a change that did not come back as made. A clear refusal
 * drops it; anything else keeps it, marked failed; once part of a change is stored its row always stays.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { clearAuditFailed, markAuditFailed, refused, settled } from '../src/lib/audit/settle';
import { sqliteD1 } from './d1-sqlite';

const withStatus = (status: number) => Object.assign(new Error('x'), { status });

async function row(db: D1Database, newValue: string, id = 'a1') {
  await db.prepare('INSERT INTO site_settings_log (id, key, old_value, new_value, actor_id, created_at) VALUES (?, ?, ?, ?, ?, ?)').bind(id, 'k', null, newValue, 'u', '2027-01-02T00:00:00.000Z').run();
}
const values = async (db: D1Database) => ((await db.prepare('SELECT new_value FROM site_settings_log ORDER BY id').all<{ new_value: string }>()).results ?? []).map((r) => r.new_value);

describe('an audited change that fails', () => {
  it('only a clear 4xx is a refusal', () => {
    for (const status of [400, 403, 404, 409, 422, 429]) assert.equal(refused(withStatus(status)), true, String(status));
    for (const error of [withStatus(408), withStatus(500), withStatus(502), withStatus(503), new Error('down'), { status: '404' }, null, undefined, 'x']) assert.equal(refused(error), false, String(error));
  });

  it('refused: the row goes; anything else: it stays, marked', async () => {
    for (const [error, left] of [[withStatus(409), 0], [withStatus(503), 1], [withStatus(408), 1], [new Error('timeout'), 1]] as const) {
      const db = sqliteD1();
      await row(db, '{"action":"edit"}');
      await assert.rejects(settled(db, 'a1', async () => { throw error; }), (e) => e === error);
      assert.equal((await values(db)).length, left);
    }
  });

  it('once something is stored, a later refusal keeps the row', async () => {
    const db = sqliteD1();
    await row(db, '{"action":"credential-set","details":{"field":"apiKey"}}');
    await assert.rejects(settled(db, 'a1', async (stored) => { stored(); throw withStatus(404); }));
    assert.deepEqual((await values(db)).map((v) => JSON.parse(v)), [{ action: 'credential-set', details: { field: 'apiKey', failed: true } }]);
  });

  it('a change that is made leaves its row as it is', async () => {
    const db = sqliteD1();
    await row(db, '{"action":"edit"}');
    assert.equal(await settled(db, 'a1', async () => 7), 7);
    assert.deepEqual(await values(db), ['{"action":"edit"}']);
  });

  it('marks every kind of stored value, and clears the mark for a later attempt', async () => {
    const db = sqliteD1();
    const cases: Array<[string, unknown]> = [
      ['{"action":"a"}', { action: 'a', details: { failed: true } }],
      ['{"action":"a","details":{"x":1}}', { action: 'a', details: { x: 1, failed: true } }],
      ['{"perDay":5}', { perDay: 5, failed: true }],
      ['read', { value: 'read', failed: true }],
      ['[1,2]', { value: [1, 2], failed: true }],
      ['true', { value: 1, failed: true }],
    ];
    for (const [i, [value]] of cases.entries()) await row(db, value, `r${i}`);
    const ids = cases.map((_, i) => `r${i}`);
    await markAuditFailed(db, ids);
    await markAuditFailed(db, ids);
    const marked = (await values(db)).map((v) => JSON.parse(v));
    assert.deepEqual(marked.slice(0, 5), cases.slice(0, 5).map(([, want]) => want));
    await clearAuditFailed(db, ['r1', 'r2']);
    assert.deepEqual((await values(db)).slice(1, 3).map((v) => JSON.parse(v)), [{ action: 'a', details: { x: 1 } }, { perDay: 5 }]);
  });

  it('an audit log that cannot be written never hides the error of the change', async () => {
    const error = withStatus(500);
    const broken = { prepare: () => { throw new Error('D1 down'); } };
    await assert.rejects(settled(broken as never, ['a', 'b'], async () => { throw error; }), (e) => e === error);
  });

  it('no other file drops a row of the audit log itself', () => {
    const src = fileURLToPath(new URL('../src', import.meta.url));
    const files = (readdirSync(src, { recursive: true }) as string[]).filter((f) => f.endsWith('.ts') && f !== join('lib', 'audit', 'settle.ts'));
    const own = files.filter((f) => /DELETE FROM site_settings_log|dropAudit/.test(readFileSync(join(src, f), 'utf8')));
    assert.deepEqual(own.sort(), ['lib/ads/link-watch.ts', 'lib/ads/reports.ts', 'lib/content/audit.ts', 'routers/ads.router.ts']);
  });
});
