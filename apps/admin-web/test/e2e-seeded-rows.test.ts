import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { SEEDED_ROWS, seededRowDeletes } from '../e2e/support/seeded-rows';

const E2E = path.join(__dirname, '../e2e');
const PREFIX = 'e2e-admin-52498902097-1-chromium-';

/** Removed from the teardown by the run's marker (cleanup.ts eraseLocalRows and eraseLocalCopies). */
const SWEPT_BY_MARKER = ['content_ownership', 'site_settings_log'];
/** 23-purge-completeness: the purge itself must remove it, so a row that stays is reported. */
const PRODUCT_REMOVES = ['notifications'];

test('every table a spec seeds under the run prefix is emptied of those rows by the teardown', () => {
  const known = new Set([...SEEDED_ROWS.map((r) => r.table), ...SWEPT_BY_MARKER, ...PRODUCT_REMOVES]);
  const missing = fs
    .readdirSync(E2E)
    .filter((file) => file.endsWith('.spec.ts'))
    .flatMap((file) => {
      const source = fs.readFileSync(path.join(E2E, file), 'utf8');
      if (!source.includes('${E2E_ENTITY_PREFIX}')) return [];
      return [...source.matchAll(/INSERT (?:OR [A-Z]+ )?INTO ([a-z_]+)/g)].map((m) => m[1]!).filter((table) => !known.has(table)).map((table) => `${file}: ${table}`);
    });
  assert.deepEqual(missing, []);
});

test('only rows whose own id starts with this run’s prefix are deleted', () => {
  const kids = seededRowDeletes(PREFIX).find(({ sql }) => sql.includes('kids_checks'));
  assert.deepEqual(kids, { database: 'al-ummah-now-search', sql: `DELETE FROM kids_checks WHERE instr(video_id, '${PREFIX}') = 1` });
});

test('without a run prefix nothing is deleted', () => {
  assert.throws(() => seededRowDeletes(''), /entity prefix/);
  assert.throws(() => seededRowDeletes("x' OR 1=1 --"), /entity prefix/);
});
