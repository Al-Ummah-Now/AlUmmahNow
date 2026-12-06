import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Cloudflare } from './cloudflare.ts';
import { checkTargetAccount, dataTables, EMPTY_BUCKETS, EMPTY_D1, emptyBucket, emptyEnv, emptyPlan } from './empty.ts';
import type { S3, S3Object } from './s3.ts';

const TARGET = 'b'.repeat(32);
const SOURCE = 'a'.repeat(32);

function idMaps(env: string, target = TARGET) {
  const root = mkdtempSync(join(tmpdir(), 'empty-test-'));
  mkdirSync(join(root, 'id-maps'));
  writeFileSync(join(root, 'id-maps', env + '.json'), JSON.stringify({version: 1, env, sourceAccount: SOURCE, targetAccount: target, ids: {}}));
  return root;
}

/** An in-memory R2 with the calls empty.ts makes. */
function fakeS3(buckets: Record<string, string[]>, failing = new Set<string>()) {
  const deleted: string[] = [];
  const s3 = {
    deleted,
    async send(_method: string, bucket: string, _key: string, options: {query?: Record<string, string>}) {
      const keys = buckets[bucket] ?? [];
      const start = Number(options.query?.['continuation-token'] ?? 0);
      const page = keys.slice(start, start + 2);
      const truncated = start + 2 < keys.length;
      return new Response(page.map(key => `<Contents><Key>${key}</Key><Size>10</Size></Contents>`).join('') +
        `<IsTruncated>${truncated}</IsTruncated>` + (truncated ? `<NextContinuationToken>${start + 2}</NextContinuationToken>` : ''));
    },
    async list(bucket: string, _prefix: string, limit: number): Promise<S3Object[]> {
      return (buckets[bucket] ?? []).slice(0, limit).map(key => ({key, size: 10, lastModified: '', etag: ''}));
    },
    async delete(bucket: string, key: string) {
      if (failing.has(key)) throw new Error('R2 DELETE failed');
      buckets[bucket] = buckets[bucket].filter(other => other !== key);
      deleted.push(bucket + '/' + key);
    },
  };
  return s3 as unknown as S3 & {deleted: string[]};
}

/** A Cloudflare API with the env's buckets, one D1 database and no KV or Durable Objects. */
function fakeTarget(buckets: string[], tables: Record<string, number>, writes: string[]) {
  const rows = {...tables};
  return new Cloudflare(TARGET, 'test', async (input, init) => {
    const url = new URL(String(input));
    const path = url.pathname.replace('/client/v4/accounts/' + TARGET, '');
    const ok = (result: unknown) => Response.json({success: true, result, result_info: {total_pages: 1, total_count: 0}});
    if (path === '/r2/buckets') return ok({buckets: buckets.map(name => ({name}))});
    if (path === '/d1/database') {
      const name = url.searchParams.get('name');
      return ok(name === 'al-ummah-now-search-stage' ? [{name, uuid: 'db1'}] : []);
    }
    if (path === '/d1/database/db1/query') {
      const {sql} = JSON.parse(String(init?.body)) as {sql: string};
      if (sql.startsWith('SELECT name, sql')) {
        return ok([{success: true, results: [...Object.keys(rows).map(name => ({name, sql: 'CREATE TABLE'})),
          {name: 'd1_migrations', sql: 'CREATE TABLE'}, {name: '_cf_KV', sql: 'CREATE TABLE'}]}]);
      }
      const count = sql.match(/^SELECT COUNT\(\*\) AS n FROM "(.+)"$/);
      if (count) return ok([{success: true, results: [{n: rows[count[1]]}]}]);
      const remove = sql.match(/^DELETE FROM "(.+)"$/);
      if (remove) {
        writes.push(sql);
        rows[remove[1]] = 0;
        return ok([{success: true, results: []}]);
      }
    }
    if (path === '/storage/kv/namespaces' || path === '/workers/durable_objects/namespaces') return ok([]);
    return Response.json({success: false, errors: [{code: 404}]}, {status: 404});
  });
}

test('the allowlists hold -<env> user-data names only, never a kept kind, and refuse any other env', () => {
  for (const env of ['stage', 'qa'] as const) {
    const plan = emptyPlan(env);
    for (const name of [...plan.buckets, ...plan.databases.map(database => database.name)]) {
      assert.ok(name.endsWith('-' + env), name);
      assert.doesNotMatch(name, /csam|evidence|report|backup|sourcemap|analytics-lake|diagnostic|global-settings|theme|cms|-d1-/, name);
    }
  }
  assert.deepEqual(EMPTY_BUCKETS.qa, EMPTY_BUCKETS.stage.map(name => name.replace(/-stage$/, '-qa')), 'QA mirrors stage');
  assert.deepEqual(EMPTY_D1.qa, EMPTY_D1.stage.map(database => ({...database, name: database.name.replace(/-stage$/, '-qa')})));
  const tables = EMPTY_D1.stage.flatMap(database => database.tables);
  assert.ok(tables.includes('content_ownership'), 'the D1 copy of the handles is emptied');
  for (const config of ['creator_tiers', 'creator_tier_settings', 'video_categories', 'feature_switches', 'discovery_rails', 'qaf_settings',
    'support_country_rules', 'search_meta', 'admin_jobs', 'admin_comments', 'lake_days', 'd1_migrations']) {
    assert.ok(!tables.includes(config), config + ' is config or history: never emptied');
  }
  assert.ok(EMPTY_BUCKETS.stage.includes('channel-tabs-stage'), 'the handle index is emptied');
  for (const env of ['prod', 'production', '', 'stage ', 'dev']) assert.throws(() => emptyPlan(env), /stage or qa only/);
});

test('it runs on the env\'s target account only', () => {
  const root = idMaps('stage');
  checkTargetAccount(new Cloudflare(TARGET, 't'), 'stage', root);
  assert.throws(() => checkTargetAccount(new Cloudflare(SOURCE, 't'), 'stage', root), /not the stage target account/);
  assert.throws(() => checkTargetAccount(new Cloudflare('c'.repeat(32), 't'), 'stage', root), /not the stage target account/);
  assert.throws(() => checkTargetAccount(new Cloudflare(TARGET, 't'), 'stage', idMaps('stage', SOURCE)), /not the stage target account/);
});

test('a database empty keeps SQLite and Cloudflare internals, migrations and FTS shadow tables', () => {
  assert.deepEqual(dataTables([
    {name: 'videos', sql: 'CREATE TABLE videos (id)'},
    {name: 'videos_fts', sql: 'CREATE VIRTUAL TABLE videos_fts USING fts5(title)'},
    {name: 'videos_fts_data', sql: 'CREATE TABLE \'videos_fts_data\'(id)'},
    {name: 'videos_fts_idx', sql: 'CREATE TABLE \'videos_fts_idx\'(id)'},
    {name: 'd1_migrations', sql: 'CREATE TABLE d1_migrations (id)'},
    {name: '_cf_KV', sql: 'CREATE TABLE _cf_KV (key)'},
    {name: 'sqlite_sequence', sql: 'CREATE TABLE sqlite_sequence(name,seq)'},
    {name: 'notifications', sql: 'CREATE TABLE notifications (id)'},
  ]), ['notifications', 'videos', 'videos_fts']);
});

test('a bucket empty deletes every key, sets failures aside and says it is not done', async () => {
  const s3 = fakeS3({'videos-stage': ['a', 'b', 'c', 'd', 'e']}, new Set(['c']));
  const log: string[] = [];
  const result = await emptyBucket(s3, 'videos-stage', Date.now() + 60_000, line => void log.push(line), 2);
  assert.deepEqual(result, {deleted: 4, failed: 1, done: false});
  const again = await emptyBucket(fakeS3({'videos-stage': ['c']}), 'videos-stage', Date.now() + 60_000, () => {}, 2);
  assert.deepEqual(again, {deleted: 1, failed: 0, done: true}, 'a second run finishes it');
});

test('a dry run counts and deletes nothing; a confirmed run empties the allowlist only', async () => {
  const root = idMaps('stage');
  const buckets = (): Record<string, string[]> => ({
    'channel-tabs-stage': ['handles/a', 'handles/b', 'handles/c'],
    'al-ummah-now-csam-evidence-stage': ['evidence/1'],
    'admin-backups-stage': ['backup/1'],
    'channel-tabs-prod-lookalike': ['x'],
  });
  const names = ['channel-tabs-stage', 'al-ummah-now-csam-evidence-stage', 'admin-backups-stage', 'channel-tabs-prod-lookalike'];

  const dryS3 = fakeS3(buckets());
  const dryWrites: string[] = [];
  let drySummary = '';
  await emptyEnv(fakeTarget(names, {content_ownership: 7, creator_tiers: 3}, dryWrites), dryS3, 'stage', false, {root, log: () => {}, summary: text => void (drySummary = text)});
  assert.deepEqual(dryS3.deleted, []);
  assert.deepEqual(dryWrites, []);
  assert.match(drySummary, /\| R2 channel-tabs-stage \| 3 objects, 0\.00 GB \| empty the objects, keep the bucket \|/);
  assert.match(drySummary, /\| R2 videos-stage \| missing \| nothing to do \|/);
  assert.match(drySummary, /\| D1 al-ummah-now-search-stage \| 7 rows to delete: content_ownership 7; keeps creator_tiers 3 \| delete those rows/);
  assert.match(drySummary, /al-ummah-now-csam-evidence-stage: CSAM evidence/);
  assert.doesNotMatch(drySummary, new RegExp(TARGET), 'no account id in the summary');

  const s3 = fakeS3(buckets());
  const writes: string[] = [];
  let summary = '';
  await emptyEnv(fakeTarget(names, {content_ownership: 7, creator_tiers: 3}, writes), s3, 'stage', true, {root, log: () => {}, summary: text => void (summary = text)});
  assert.deepEqual(s3.deleted.sort(), ['channel-tabs-stage/handles/a', 'channel-tabs-stage/handles/b', 'channel-tabs-stage/handles/c']);
  assert.deepEqual(writes, ['DELETE FROM "content_ownership"'], 'config tables keep their rows');
  assert.match(summary, /\| R2 channel-tabs-stage \| 3 objects, 0\.00 GB \| 3 deleted, empty \|/);
  assert.match(summary, /\| D1 al-ummah-now-search-stage \| 7 rows: content_ownership 7; keeps creator_tiers 3 \| those rows deleted \|/);

  await assert.rejects(emptyEnv(fakeTarget(names, {}, []), fakeS3(buckets()), 'prod', true, {root, log: () => {}, summary: () => {}}), /stage or qa only/);
});
