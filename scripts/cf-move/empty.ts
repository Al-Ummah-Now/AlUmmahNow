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
const SEARCH_TABLES = ['content_ownership', 'channel_access', 'creator_tier_assignments',
  // The search index of the emptied content, so search shows no ghosts. The FTS shadow tables follow their table.
  'search_videos', 'search_videos_fts', 'search_channels', 'search_channels_fts', 'search_playlists', 'search_playlists_fts',
  'search_posts', 'search_posts_fts', 'search_transcripts', 'search_transcripts_fts', 'search_tombstones', 'index_repairs',
  // Comments, live streams and media records of the old users' videos (empty on stage, a few rows on QA)
  'channel_comments', 'channel_comment_sigs', 'live_stream_metadata', 'media_jobs', 'media_originals', 'media_provider_refs'];
/**
 * search_meta keeps its other rows (admin counts, ranking salts, privacy passes, cleanup runs). The reconcile pass
 * cursor (`sweep:<entity>`, lib/search/backfill.ts) and drift flag (`search:drift:<entity>`) describe the old
 * index: a cursor left mid-pass would skip the keys before it. Deleting them is the code's own reset (writeState(null)
 * and a clean pass do the same), so the next pass starts from the first key.
 */
const SEARCH_META_RESET = ['sweep:', 'search:drift:'];
/**
 * Rows of a kept table that stand for the emptied data, deleted by an exact match; the rest of the table stays.
 * upload_rate_leases: a `channel_create` reservation counts toward its owner's channel limit while its channel is neither
 * in content_ownership nor tombstoned (api-videos lib/creatorTiers.ts countChannelSlots, 24 h). Once those tables are
 * emptied, every earlier create reads as one still in flight and the reseed hits `channel_limit` (QA, 2026-12-06).
 * Upload leases and the rate windows stay.
 */
export interface RowReset {table: string; column: string; value: string}
const SEARCH_ROW_RESETS: readonly RowReset[] = [{table: 'upload_rate_leases', column: 'operation', value: 'channel_create'}];
const NOTIFICATION_TABLES = ['channel_subscriptions', 'channel_subscribers', 'channel_subscriber_counts',
  'channel_subscription_imports', 'channel_subscription_import_state', 'analytics_daily', 'analytics_dedupe', 'notifications', 'liked_videos'];
export const EMPTY_D1: Record<EmptyEnv, readonly {name: string; tables: readonly string[]; metaReset?: readonly string[]; rowResets?: readonly RowReset[]}[]> = {
  stage: [{name: 'al-ummah-now-search-stage', tables: SEARCH_TABLES, metaReset: SEARCH_META_RESET, rowResets: SEARCH_ROW_RESETS}, {name: 'al-ummah-now-notifications-stage', tables: NOTIFICATION_TABLES}],
  qa: [{name: 'al-ummah-now-search-qa', tables: SEARCH_TABLES, metaReset: SEARCH_META_RESET, rowResets: SEARCH_ROW_RESETS}, {name: 'al-ummah-now-notifications-qa', tables: NOTIFICATION_TABLES}],
};

/**
 * Every KV namespace of the env, by the part of its title after `al-ummah-now-<env>-`, with why it stays. None is a
 * cache or index of the emptied data, so none is emptied; a namespace not listed here is reported as unclassified.
 */
export const KV_CLASSES: Record<string, string> = {
  'auth-storage': 'Auth-owned (OpenAuth storage): keep',
  'auth-themes': 'Auth-owned (login themes): keep',
  'token-revocations': 'Auth-written token revocation list: keep',
  'app-config': 'config and flags for the native apps: keep',
  'content-snapshot': 'UI: snapshot of the CMS site content, not user data: keep',
  feed: 'CMS: news feed heads, not user data: keep',
  'tus-sessions': 'upload sessions: keep',
  'mcp-sessions-kv': 'MCP sessions: keep',
  'human-verified': 'Turnstile passes (rate limiting): keep',
  'idempotency-kv': 'idempotency keys: keep',
  'scheduler-locks': 'scheduler locks: keep',
  'scheduler-metrics': 'scheduler metrics: keep',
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
  const databases = EMPTY_D1[env].map(database => ({name: database.name, tables: [...database.tables], metaReset: [...database.metaReset ?? []], rowResets: [...database.rowResets ?? []]}));
  for (const name of [...buckets, ...databases.map(database => database.name)]) {
    if (!name.endsWith('-' + env)) throw new Error(`${name} is not a ${env} name`);
    if (NEVER.test(name)) throw new Error(`${name} is never emptied`);
  }
  for (const table of databases.flatMap(database => database.tables)) {
    if (/^(sqlite_|_cf_|d1_migrations$)/.test(table) || /setting|config|tier(s|_settings)$|switch|categor|rail|support|admin|lake/.test(table)) {
      throw new Error(`${table} is never emptied`);
    }
  }
  for (const reset of databases.flatMap(database => database.rowResets)) {
    if (![reset.table, reset.column].every(name => /^[a-z_]+$/.test(name)) || !reset.value) throw new Error(`${reset.table}: not a row reset`);
    if (databases.some(database => database.tables.includes(reset.table))) throw new Error(`${reset.table} is emptied whole: no row reset`);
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

const prefixed = (column: string, prefixes: string[]) => '(' + prefixes.map(() => `substr(${column}, 1, ?) = ?`).join(' OR ') + ')';
const prefixArgs = (prefixes: string[]) => prefixes.flatMap(prefix => [prefix.length, prefix]);

/** The search_meta keys of index state (names like sweep:video, never ids). */
async function metaState(target: Cloudflare, id: string, prefixes: string[]) {
  const rows = await d1Read(target, id, `SELECT key FROM search_meta WHERE ${prefixed('key', prefixes)} ORDER BY key`, prefixArgs(prefixes)) as {key: string}[];
  return rows.map(row => row.key);
}

/** Rows each reset matches, by `table.column=value`; a table the database lacks counts none. */
async function rowResetCounts(target: Cloudflare, id: string, resets: RowReset[], present: Record<string, number>) {
  const out: {reset: RowReset; n: number}[] = [];
  for (const reset of resets) {
    const n = reset.table in present ? Number((await d1Read(target, id, `SELECT COUNT(*) AS n FROM ${quote(reset.table)} WHERE ${quote(reset.column)} = ?`, [reset.value]))[0]?.n ?? 0) : 0;
    out.push({reset, n});
  }
  return out;
}

async function applyRowResets(target: Cloudflare, id: string, resets: RowReset[], present: Record<string, number>) {
  for (const reset of resets) {
    if (reset.table in present) await d1Query(target, id, `DELETE FROM ${quote(reset.table)} WHERE ${quote(reset.column)} = ?`, [reset.value]);
  }
  return (await rowResetCounts(target, id, resets, present)).every(row => row.n === 0);
}

async function resetMeta(target: Cloudflare, id: string, prefixes: string[]) {
  if (!prefixes.length) return true;
  await d1Query(target, id, `DELETE FROM search_meta WHERE ${prefixed('key', prefixes)}`, prefixArgs(prefixes));
  return (await metaState(target, id, prefixes)).length === 0;
}

/**
 * Read-only: what wrote the admin jobs and deletions (stage purged old data by itself after it went live). Kinds,
 * statuses, system actors and times only; a user id shows as "a user".
 */
async function adminActivity(target: Cloudflare, id: string, out: (line: string) => void) {
  const actor = (column: string) => `CASE WHEN ${column} LIKE 'system%' OR ${column} LIKE 'webhook:%' OR ${column} LIKE 'cron%' OR ${column} LIKE 'scheduler%' OR ${column} = 'e2e-run-sweep' THEN ${column} ELSE 'a user' END`;
  const jobs = await d1Read(target, id, `SELECT kind, target_kind, status, ${actor('actor_id')} AS actor, COUNT(*) AS n, MIN(created_at) AS first, MAX(created_at) AS last
    FROM admin_jobs GROUP BY 1, 2, 3, 4 ORDER BY n DESC LIMIT 40`);
  out('');
  out('Admin jobs (read-only, kept):');
  out('');
  out('| Kind | Target | Status | Actor | Jobs | First | Last |');
  out('| --- | --- | --- | --- | --- | --- | --- |');
  for (const row of jobs) out(`| ${row.kind} | ${row.target_kind} | ${row.status} | ${row.actor} | ${row.n} | ${row.first} | ${row.last} |`);
  const deletions = await d1Read(target, id, `SELECT kind, ${actor('deleted_by')} AS actor, CASE WHEN purged_at IS NULL THEN 'pending' ELSE 'purged' END AS state,
    COUNT(*) AS n, MIN(deleted_at) AS first, MAX(deleted_at) AS last FROM admin_deletions GROUP BY 1, 2, 3 ORDER BY n DESC LIMIT 40`);
  out('');
  out('Admin deletions (read-only, kept):');
  out('');
  out('| Kind | Deleted by | State | Rows | First | Last |');
  out('| --- | --- | --- | --- | --- | --- |');
  for (const row of deletions) out(`| ${row.kind} | ${row.actor} | ${row.state} | ${row.n} | ${row.first} | ${row.last} |`);
  const errors = await d1Read(target, id, `SELECT kind, status, last_error AS error, COUNT(*) AS n, MAX(updated_at) AS last FROM admin_jobs
    WHERE status NOT IN ('succeeded', 'queued', 'running') GROUP BY 1, 2, 3 ORDER BY n DESC LIMIT 40`);
  out('');
  out('Admin jobs not succeeded, by error (read-only; ids masked):');
  out('');
  out('| Kind | Status | Error | Jobs | Last |');
  out('| --- | --- | --- | --- | --- |');
  for (const row of errors) out(`| ${row.kind} | ${row.status} | ${maskError(row.error)} | ${row.n} | ${row.last} |`);
}

/** A job error for a public log: ids, hex, emails and long numbers masked, one line, at most 160 characters. */
export function maskError(error: unknown) {
  if (error === null || error === undefined || error === '') return '-';
  return String(error)
    .replace(/[\w.+-]+@[\w.-]+/g, '<email>')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<id>')
    .replace(/\b[0-9a-f]{16,}\b/gi, '<id>')
    .replace(/\b[A-Za-z0-9_-]{20,}\b/g, '<id>')
    .replace(/\d{6,}/g, '<n>')
    .replace(/[|\r\n]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .slice(0, 160);
}

/** Read-only: the env's KV namespaces (by title) and Durable Object namespaces, with what they hold. */
async function listOtherState(target: Cloudflare, env: EmptyEnv, out: (line: string) => void) {
  const namespaces = await target.list<Item>(target.account + '/storage/kv/namespaces', {per_page: 100});
  for (const namespace of namespaces.filter(row => String(row.title).split(/[-_ ]/).includes(env))) {
    const keys = await target.list<Item>(target.account + '/storage/kv/namespaces/' + segment(String(namespace.id)) + '/keys',
      {limit: 1000}, undefined, true).then(rows => String(rows.length)).catch(() => 'unreadable');
    const kind = String(namespace.title).replace(new RegExp(`^al-ummah-now-${env}-`), '');
    out(`| KV ${namespace.title} | ${keys} keys | ${KV_CLASSES[kind] ?? 'unclassified: not emptied'} |`);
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
  for (const {name, tables, metaReset, rowResets} of plan.databases) {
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
    const meta = 'search_meta' in counts && metaReset.length ? await metaState(target, id, metaReset) : [];
    const resets = meta.length ? `; search_meta index state ${meta.join(', ')}` : '';
    const matched = (await rowResetCounts(target, id, rowResets, counts)).filter(row => row.n > 0);
    const rowsOf = matched.length ? `; of kept tables ${matched.map(row => `${row.reset.table} ${row.reset.column}=${row.reset.value} ${row.n}`).join(', ')}` : '';
    const more = meta.length || matched.length;
    if (!apply || (rows === 0 && !more)) {
      out(`| D1 ${name} | ${rows} rows to delete: ${list(emptied)}${resets}${rowsOf}${keeps} | ${rows || more ? 'delete those rows' + (meta.length ? ' and reset that index state' : '') + ', keep every other table and row, the schema and migrations' : 'already empty'} |`);
      continue;
    }
    const done = await emptyTables(target, id, emptied) && await resetMeta(target, id, metaReset) && await applyRowResets(target, id, rowResets, counts);
    if (!done) unfinished++;
    out(`| D1 ${name} | ${rows} rows: ${list(emptied)}${resets}${rowsOf}${keeps} | ${done ? 'those rows deleted' + (meta.length ? ', index state reset' : '') : 'NOT empty: run again'} |`);
  }
  const searchId = await databaseId(target, 'al-ummah-now-search-' + plan.env);
  if (searchId) await adminActivity(target, searchId, out).catch(error => out(`Admin activity unreadable: ${error instanceof Error ? error.message : 'unknown'}`));
  out('');
  out('| Name | Holds | Class |');
  out('| --- | --- | --- |');
  await listOtherState(target, plan.env, out).catch(error => out(`| KV and Durable Objects | unreadable: ${error instanceof Error ? error.message : 'unknown'} | - |`));
  out('');
  out('Left alone:');
  for (const kept of KEPT) out(`- ${kept.name.replaceAll('<env>', plan.env)}: ${kept.reason}`);
  summary(lines.join('\n'));
  if (unfinished) throw new Error(`${unfinished} bucket(s) or database(s) are not empty yet: run the job again`);
}
