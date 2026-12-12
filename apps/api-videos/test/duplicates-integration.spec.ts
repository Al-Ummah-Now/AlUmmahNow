import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SearchDb } from '@al-ummah/shared-types';
import worker from '../src/index';
import { DuplicateVideoBusy, withDuplicateVideoLeases } from '../src/lib/duplicates/leases';
import { SqliteD1 } from './search-sqlite-d1';

test('a removal lease claims all overlapping video IDs or claims none', async () => {
  const db = new SqliteD1();
  try {
    const search = db as unknown as SearchDb;
    await withDuplicateVideoLeases(search, ['video-b', 'video-a'], async (lease) => {
      assert.equal(await lease.renew(), true);
      await assert.rejects(withDuplicateVideoLeases(search, ['video-c', 'video-b'], async () => true), DuplicateVideoBusy);
      assert.equal(db.count('duplicate_video_leases'), 2);
      assert.equal(await withDuplicateVideoLeases(search, ['video-c'], async () => true), true);
    });
    assert.equal(db.count('duplicate_video_leases'), 0);
  } finally {
    db.db.close();
  }
});

test('duplicate management endpoints turn off in both locales while the anonymous resolver survives', async () => {
  const env = { FEATURES_FORCE_OFF: 'duplicates', ENVIRONMENT: 'test' };
  const ctx = { waitUntil() {}, passThroughOnException() {} };
  for (const locale of ['en', 'ar']) {
    const headers = { 'X-App-Locale': locale };
    const response = await worker.fetch(new Request('https://videos.example/api/v1/duplicates/groups', { headers }), env as never, ctx as never);
    assert.equal(response.status, 404);
    const failure = await response.json() as { code: string; feature: string; lang: string };
    assert.equal(failure.code, 'feature_off');
    assert.equal(failure.feature, 'duplicates');
    assert.equal(failure.lang, locale);
    const resolver = await worker.fetch(new Request('https://videos.example/api/v1/duplicates/resolve/test-id', { headers }), env as never, ctx as never);
    assert.equal(resolver.status, 404);
    assert.equal((await resolver.json() as { code: string }).code, 'not_found');
    assert.equal(resolver.headers.get('Cache-Control'), 'no-store');
  }
});
