// Empties the stale data of a pre-production env (stage or QA) in the target account, so it starts fresh and the seed
// (seed-qa.yml) owns every account, handle and video in it. The move copied the Nov 29-30 data of the old account; its
// handle index (channel-tabs) still claims the seed's handles for user ids that no longer exist.
//
// Guards:
//   - Allowlist only. Every name is listed below, ends in -<env>, and nothing is ever matched on a prefix: production
//     and other projects share the account.
//   - Never: CSAM evidence, reports (moderation preservation), backups, sourcemaps, the analytics lake, diagnostics,
//     global settings, theme packages, the CMS bucket, the Auth D1 (the rotated clients and the seeded accounts).
//   - Objects and rows only. Buckets, databases, bindings, CORS, lifecycle rules and migrations stay as they are.
//     In D1 only the listed tables of old users' rows are emptied: the search database also holds the app's config.
//   - The target account of the env's id map only, never its source account.
//   - Dry run unless confirmed: it lists names and counts only (in the log and the job summary).
//   - Idempotent: each pass lists what is left and deletes it, so a run that stops partway is simply run again.
// Logs are public: names and counts only. No ids.
import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { Cloudflare, segment } from './cloudflare.ts';
import { d1Query, d1Read } from './copy.ts';
import type { Item } from './discovery.ts';
import { readJson } from './files.ts';
import type { S3 } from './s3.ts';

export type EmptyEnv = 'stage' | 'qa';

/** R2 buckets whose objects are emptied: user data (videos, channels, handles, profiles, messages, media). */
export const EMPTY_BUCKETS: Record<EmptyEnv, readonly string[]> = {
  stage: [
    'videos-stage', 'channels-stage', 'channel-tabs-stage', 'channel-sections-stage', 'profiles-stage', 'playlists-stage',
    'community-posts-stage', 'scheduled-videos-stage', 'subtitles-stage', 'watch-history-stage', 'upload-defaults-stage',
    'al-ummah-now-messages-stage', 'al-ummah-now-media-stage', 'al-ummah-now-media-private-stage',
    'al-ummah-now-media-originals-stage', 'al-ummah-now-live-stage',
  ],
  qa: [
    'videos-qa', 'channels-qa', 'channel-tabs-qa', 'channel-sections-qa', 'profiles-qa', 'playlists-qa',
    'community-posts-qa', 'scheduled-videos-qa', 'subtitles-qa', 'watch-history-qa', 'upload-defaults-qa',
    'al-ummah-now-messages-qa', 'al-ummah-now-media-qa', 'al-ummah-now-media-private-qa',
    'al-ummah-now-media-originals-qa', 'al-ummah-now-live-qa',
  ],
};

/**
 * D1 tables whose rows are emptied, per database: the old users' rows only. The search database is also the app's
 * config store (tiers, categories, feature switches, rails, support rules, some rows written by migrations), so a
 * database is never emptied whole: every other table keeps its rows, and the summary lists the ones that hold some.
 */
const SEARCH_TABLES = ['content_ownership', 'channel_access', 'creator_tier_assignments'];
const NOTIFICATION_TABLES = ['channel_subscriptions', 'channel_subscribers', 'channel_subscriber_counts',
  'channel_subscription_imports', 'channel_subscription_import_state', 'analytics_daily', 'analytics_dedupe'];
export const EMPTY_D1: Record<EmptyEnv, readonly {name: string; tables: readonly string[]}[]> = {
  stage: [{name: 'al-ummah-now-search-stage', tables: SEARCH_TABLES}, {name: 'al-ummah-now-notifications-stage', tables: NOTIFICATION_TABLES}],
  qa: [{name: 'al-ummah-now-search-qa', tables: SEARCH_TABLES}, {name: 'al-ummah-now-notifications-qa', tables: NOTIFICATION_TABLES}],
};

/** Shown in every summary, so what was left alone is on record with the reason. */
export const KEPT: readonly {name: string; reason: string}[] = [
  {name: 'al-ummah-now-csam-evidence-<env>', reason: 'CSAM evidence, 1-year preservation'},
  {name: 'reports-<env>, al-ummah-now-reports-<env> (D1)', reason: 'moderation reports, preservation'},
  {name: 'admin-backups-<env>', reason: 'backups'},
  {name: 'al-ummah-now-sourcemaps-<env>', reason: 'sourcemaps'},
  {name: 'al-ummah-now-analytics-lake-<env>', reason: 'analytics lake'},
  {name: 'al-ummah-now-diagnostics-<env>', reason: 'diagnostics, not user data'},
  {name: 'global-settings-<env>, theme-packages-<env>, al-ummah-now-cms-<env>', reason: 'site settings and content, not user data'},
  {name: 'al-ummah-now-d1-<env> (Auth D1)', reason: 'fresh: the rotated OAuth clients and the seeded accounts'},
  {name: 'al-ummah-now-costs-<env>, al-ummah-now-status-<env> (D1)', reason: 'operations, not user data'},
  {name: 'every other table of the search and notifications D1', reason: 'config (tiers, categories, switches, rails), admin jobs and comments, lake bookkeeping'},
  {name: 'KV namespaces', reason: 'token revocations, Turnstile passes, app config, upload sessions: listed, not emptied'},
  {name: 'Durable Objects', reason: 'state lives inside each object, keyed by old ids the new data never addresses: listed, not emptied'},
];

/** Words that never appear in a name this job empties, whatever the lists above say. */
const NEVER = /csam|evidence|report|backup|sourcemap|analytics-lake|diagnostic|global-settings|theme-packages|cms|costs|status|-d1-/;

/** The env's allowlists, checked: each name ends in -<env> and none is a kept kind. Throws on anything else. */
export function emptyPlan(env: string) {
  if (env !== 'stage' && env !== 'qa') throw new Error('empty runs on stage or qa only');
  const buckets = [...EMPTY_BUCKETS[env]];
  const databases = EMPTY_D1[env].map(database => ({name: database.name, tables: [...database.tables]}));
  for (const name of [...buckets, ...databases.map(database => database.name)]) {
    if (!name.endsWith('-' + env)) throw new Error(`${name} is not a ${env} name`);
    if (NEVER.test(name)) throw new Error(`${name} is never emptied`);
  }
  for (const table of databases.flatMap(database => database.tables)) {
    if (/^(sqlite_|_cf_|d1_migrations$)/.test(table) || /setting|config|tier(s|_settings)$|switch|categor|rail|support|admin|lake/.test(table)) {
      throw new Error(`${table} is never emptied`);
    }
  }
  if (new Set(buckets).size !== buckets.length || new Set(databases.map(database => database.name)).size !== databases.length) throw new Error('duplicate name');
  return {env: env as EmptyEnv, buckets, databases};
}

/** The env's id map names the target account; this job runs there and nowhere else. */
export function checkTargetAccount(target: Cloudflare, env: EmptyEnv, root = fileURLToPath(new URL('.', import.meta.url))) {
  const map = readJson<{env?: string; sourceAccount?: string; targetAccount?: string}>(join(root, 'id-maps', env + '.json'));
  if (map.env !== env || !map.targetAccount || target.id !== map.targetAccount || target.id === map.sourceAccount) {
    throw new Error(`The account is not the ${env} target account of the move`);
  }
}

const tag = (xml: string, name: string) => xml.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`))?.[1];

/** Object count and bytes, a page at a time (QA has buckets of over a million keys). */
export async function countObjects(s3: S3, bucket: string) {
  let objects = 0;
  let bytes = 0;
  let token: string | undefined;
  do {
    const query: Record<string, string> = {'list-type': '2', 'max-keys': '1000'};
    if (token) query['continuation-token'] = token;
    const xml = await (await s3.send('GET', bucket, '', {query})).text();
    for (const match of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
      objects++;
      bytes += Number(tag(match[1], 'Size') ?? 0);
    }
    token = tag(xml, 'IsTruncated') === 'true' ? tag(xml, 'NextContinuationToken') : undefined;
  } while (token);
  return {objects, bytes};
}

async function pool<T>(items: T[], size: number, work: (item: T) => Promise<void>) {
  let next = 0;
  await Promise.all(Array.from({length: Math.min(size, items.length)}, async () => {
    while (next < items.length) await work(items[next++]);
  }));
}

/**
 * Deletes every object of `bucket`: lists the first page of what is left, deletes it, and again until nothing is
 * left. Each delete retries on 429/5xx (s3.ts). A key that still fails is set aside and the bucket is reported
 * unfinished; the next run picks it up. Stops before `deadline` so the job can report.
 */
export async function emptyBucket(s3: S3, bucket: string, deadline: number, log: (line: string) => void, concurrency = 64) {
  let deleted = 0;
  const failed = new Set<string>();
  while (Date.now() < deadline) {
    const page = (await s3.list(bucket, '', 1000)).map(object => object.key).filter(key => !failed.has(key));
    if (!page.length) break;
    await pool(page, concurrency, async key => {
      try {
        await s3.delete(bucket, key);
        deleted++;
      } catch {
        failed.add(key);
      }
    });
    if (deleted && deleted % 10_000 < page.length) log(`${bucket}: ${deleted} deleted so far`);
  }
  const left = (await s3.list(bucket, '', 1)).length;
  return {deleted, failed: failed.size, done: left === 0};
}

const quote = (name: string) => '"' + name.replaceAll('"', '""') + '"';

/** The tables a D1 empty touches: no SQLite or Cloudflare internals, no migrations, no FTS shadow tables. */
export function dataTables(rows: {name: string; sql: string | null}[]) {
  const virtual = rows.filter(row => /^CREATE VIRTUAL TABLE/i.test(row.sql ?? '')).map(row => row.name);
  return rows.map(row => row.name).filter(name => !/^(sqlite_|_cf_|d1_migrations$)/.test(name))
    .filter(name => !virtual.some(table => name.startsWith(table + '_'))).sort();
}

async function databaseId(target: Cloudflare, name: string) {
  const rows = await target.list<Item>(target.account + '/d1/database', {name, per_page: 100});
  const match = rows.filter(row => row.name === name);
  if (match.length > 1) throw new Error(`${name}: more than one database has this name`);
  return match[0] ? String(match[0].uuid) : undefined;
}

async function tableCounts(target: Cloudflare, id: string) {
  const rows = await d1Read(target, id, "SELECT name, sql FROM sqlite_master WHERE type = 'table'") as {name: string; sql: string | null}[];
  const counts: Record<string, number> = {};
  for (const table of dataTables(rows)) {
    counts[table] = Number((await d1Read(target, id, `SELECT COUNT(*) AS n FROM ${quote(table)}`))[0]?.n ?? 0);
  }
  return counts;
}

/** Deletes the rows of the allowlisted tables, a table at a time; repeats while a foreign key holds some back. */
async function emptyTables(target: Cloudflare, id: string, tables: string[]) {
  const left = async () => Object.entries(await tableCounts(target, id)).filter(([table, n]) => tables.includes(table) && n > 0);
  for (let pass = 0; pass < 5; pass++) {
    const rows = await left();
    if (!rows.length) return true;
    for (const [table] of rows) await d1Query(target, id, `DELETE FROM ${quote(table)}`).catch(() => undefined);
  }
  return (await left()).length === 0;
}

const gb = (bytes: number) => (bytes / 1e9).toFixed(2) + ' GB';

/** Read-only: the env's KV namespaces (by title) and Durable Object namespaces, with what they hold. */
async function listOtherState(target: Cloudflare, env: EmptyEnv, out: (line: string) => void) {
  const namespaces = await target.list<Item>(target.account + '/storage/kv/namespaces', {per_page: 100});
  for (const namespace of namespaces.filter(row => String(row.title).split(/[-_ ]/).includes(env))) {
    const keys = await target.list<Item>(target.account + '/storage/kv/namespaces/' + segment(String(namespace.id)) + '/keys',
      {limit: 1000}, undefined, true).then(rows => String(rows.length)).catch(() => 'unreadable');
    out(`| KV ${namespace.title} | ${keys} keys | listed, not emptied |`);
  }
  const objects = await target.list<Item>(target.account + '/workers/durable_objects/namespaces', {per_page: 100}).catch(() => []);
  for (const namespace of objects.filter(row => String(row.script ?? '').endsWith('-' + env))) {
    out(`| Durable Object ${namespace.class} (${namespace.script}) | - | listed, not emptied |`);
  }
}

export async function emptyEnv(target: Cloudflare, s3: S3, env: string, apply: boolean, options: {
  log?: (line: string) => void; summary?: (markdown: string) => void; deadline?: number; root?: string;
} = {}) {
  const log = options.log ?? (line => void process.stdout.write(line + '\n'));
  const summaryFile = process.env.GITHUB_STEP_SUMMARY;
  const summary = options.summary ?? (markdown => summaryFile && appendFileSync(summaryFile, markdown + '\n'));
  const plan = emptyPlan(env);
  checkTargetAccount(target, plan.env, options.root);
  const deadline = options.deadline ?? Date.now() + 5 * 3600_000;
  const lines: string[] = [];
  const out = (line: string) => {
    lines.push(line);
    log(line);
  };
  out(`### ${apply ? 'Empty' : 'Dry run: empty'} ${plan.env} (target account)`);
  out('');
  out('| Name | Holds | ' + (apply ? 'Result' : 'Would') + ' |');
  out('| --- | --- | --- |');
  let unfinished = 0;
  const existing = new Set((await target.get<{buckets?: Item[]}>(target.account + '/r2/buckets', {per_page: 1000}))
    ?.buckets?.map(bucket => String(bucket.name)) ?? []);
  for (const bucket of plan.buckets) {
    if (!existing.has(bucket)) {
      out(`| R2 ${bucket} | missing | nothing to do |`);
      continue;
    }
    const before = await countObjects(s3, bucket);
    if (!apply || before.objects === 0) {
      out(`| R2 ${bucket} | ${before.objects} objects, ${gb(before.bytes)} | ${before.objects ? 'empty the objects, keep the bucket' : 'already empty'} |`);
      continue;
    }
    const result = await emptyBucket(s3, bucket, deadline, log);
    if (!result.done) unfinished++;
    out(`| R2 ${bucket} | ${before.objects} objects, ${gb(before.bytes)} | ${result.deleted} deleted` +
      (result.failed ? `, ${result.failed} failed` : '') + (result.done ? ', empty' : ', NOT empty: run again') + ' |');
  }
  for (const {name, tables} of plan.databases) {
    const id = await databaseId(target, name);
    if (!id) {
      out(`| D1 ${name} | missing | nothing to do |`);
      continue;
    }
    const counts = await tableCounts(target, id);
    const list = (names: string[]) => names.filter(table => counts[table] > 0).map(table => `${table} ${counts[table]}`).join(', ') || 'no rows';
    const emptied = tables.filter(table => table in counts);
    const kept = Object.keys(counts).filter(table => !tables.includes(table));
    const rows = emptied.reduce((sum, table) => sum + counts[table], 0);
    const keeps = `; keeps ${list(kept)}`;
    if (!apply || rows === 0) {
      out(`| D1 ${name} | ${rows} rows to delete: ${list(emptied)}${keeps} | ${rows ? 'delete those rows, keep every other table, the schema and migrations' : 'already empty'} |`);
      continue;
    }
    const done = await emptyTables(target, id, emptied);
    if (!done) unfinished++;
    out(`| D1 ${name} | ${rows} rows: ${list(emptied)}${keeps} | ${done ? 'those rows deleted' : 'NOT empty: run again'} |`);
  }
  await listOtherState(target, plan.env, out).catch(error => out(`| KV and Durable Objects | unreadable: ${error instanceof Error ? error.message : 'unknown'} | - |`));
  out('');
  out('Left alone:');
  for (const kept of KEPT) out(`- ${kept.name.replaceAll('<env>', plan.env)}: ${kept.reason}`);
  summary(lines.join('\n'));
  if (unfinished) throw new Error(`${unfinished} bucket(s) or database(s) are not empty yet: run the job again`);
}
