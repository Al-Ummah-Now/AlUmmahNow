/**
 * D1 rows one job change costs on the jobs dashboard (docs/admin/JOBS-DASHBOARD.md, budget: 25 written per
 * transition), counted by D1 itself in Miniflare over the real migrations:
 *
 *   cd apps/admin-api && pnpm exec tsx --conditions=import scripts/measure-job-writes.ts
 */
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { AdminBindings } from '../src/base/types';
import { drainOutbox } from '../src/lib/jobs-dashboard/project';
import { readList, readSummary, parseJobsQuery } from '../src/lib/jobs-dashboard/read';

const { Miniflare } = createRequire(createRequire(import.meta.url).resolve('wrangler'))('miniflare') as { Miniflare: new (o: unknown) => { getD1Database(n: string): Promise<D1Database>; dispose(): Promise<void> } };
const mf = new Miniflare({ modules: true, script: 'export default { fetch: () => new Response() }', d1Databases: { SEARCH_DB: 'search', REPORTS_DB: 'reports', PLAIN_DB: 'plain' } });
const read = { written: 0, read: 0 };
type Meta = { meta?: { rows_written?: number; rows_read?: number } };
const count = <T extends Meta>(r: T): T => {
  read.written += r.meta?.rows_written ?? 0;
  read.read += r.meta?.rows_read ?? 0;
  return r;
};

/** The same database, adding up what each statement wrote and read. `first()` does not say, so it runs as `all()` */
function counted(db: D1Database): D1Database {
  const raw = new WeakMap<object, D1PreparedStatement>();
  const wrap = (s: D1PreparedStatement): D1PreparedStatement => {
    const w = {
      bind: (...v: unknown[]) => wrap(s.bind(...v)),
      run: async () => count(await s.run()),
      all: async () => count(await s.all()),
      first: async () => (count(await s.all()).results[0] as never) ?? null,
    } as unknown as D1PreparedStatement;
    raw.set(w, s);
    return w;
  };
  return { prepare: (sql: string) => wrap(db.prepare(sql)), batch: async (list: D1PreparedStatement[]) => (await db.batch(list.map((s) => raw.get(s)!))).map(count) } as unknown as D1Database;
}
/** The schema the migrations end in, object by object: D1 takes one statement at a time. Search indexes (FTS) stay out. */
async function build(db: D1Database, dir: string, dashboard = true): Promise<void> {
  const raw = new DatabaseSync(':memory:');
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) raw.exec(readFileSync(join(dir, file), 'utf8'));
  const objects = raw.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 ELSE 2 END").all() as { type: string; name: string; tbl_name: string; sql: string }[];
  const virtual = objects.filter((o) => /^CREATE VIRTUAL/i.test(o.sql)).map((o) => o.name);
  const skipped = (text: string) => virtual.some((v) => text.includes(v));
  for (const o of objects) if (!/^sqlite_/.test(o.name) && (dashboard || !o.sql.includes('job_outbox')) && !skipped(o.type === 'trigger' ? o.sql : o.tbl_name)) await db.prepare(o.sql).run();
}

async function main(): Promise<void> {
  const [searchRaw, reportsRaw] = [await mf.getD1Database('SEARCH_DB'), await mf.getD1Database('REPORTS_DB')];
  await build(searchRaw, '../api-videos/migrations/search');
  const plain = await mf.getD1Database('PLAIN_DB');
  await build(plain, '../api-videos/migrations/search', false);
  await build(reportsRaw, 'migrations');
  const env = { SEARCH_DB: counted(searchRaw), REPORTS_DB: counted(reportsRaw) } as unknown as AdminBindings;
  const out: { change: string; source: number; projection: number; total: number }[] = [];
  const step = async (change: string, sql: string, ...values: unknown[]) => {
    read.written = 0;
    await env.SEARCH_DB!.prepare(sql).bind(...values).run();
    // The job's own table writes these with or without the dashboard
    const source = read.written - ((await plain.prepare(sql).bind(...values).run()).meta.rows_written ?? 0);
    read.written = 0;
    const { applied } = await drainOutbox(env, 'search');
    out.push({ change: applied ? change : `${change} (no change)`, source, projection: read.written, total: source + read.written });
  };
  const at = (m: number) => new Date(Date.UTC(2026, 11, 13, 12, m)).toISOString();
  // Every column the table insists on, with something harmless in it
  const { results: columns } = await plain.prepare("SELECT name, type FROM pragma_table_info('caption_jobs') WHERE \"notnull\" = 1 AND dflt_value IS NULL AND name NOT IN ('id', 'kind', 'status', 'created_at', 'updated_at')").all<{ name: string; type: string }>();
  const INSERT = `INSERT INTO caption_jobs (id, kind, status, created_at, updated_at, ${columns.map((c) => c.name).join(', ')}) VALUES (?1, 'transcribe', 'queued', ?2, ?2, ${columns.map((c) => (/INT|REAL/i.test(c.type) ? '0' : '?1')).join(', ')})`;
  await step('first job (watermark too)', INSERT, 'c0', at(0));
  for (const id of ['c1', 'c2']) {
    await step('queued', INSERT, id, at(1));
    await step('running', "UPDATE caption_jobs SET status = 'transcribing', attempts = 1, updated_at = ?2 WHERE id = ?1", id, at(2));
    if (id === 'c1') await step('succeeded', "UPDATE caption_jobs SET status = 'ready', updated_at = ?2 WHERE id = ?1", id, at(3));
    else {
      await step('failed', "UPDATE caption_jobs SET status = 'failed', error = 'timed out', updated_at = ?2 WHERE id = ?1", id, at(3));
      await step('queued again', "UPDATE caption_jobs SET status = 'queued', attempts = 0, error = NULL, updated_at = ?2 WHERE id = ?1", id, at(4));
    }
  }
  process.stdout.write(`${out.map((r) => `${r.change.padEnd(28)} outbox ${String(r.source).padStart(3)}  projection ${String(r.projection).padStart(3)}  total ${String(r.total).padStart(3)}`).join('\n')}\n`);
  read.written = 0;
  await env.REPORTS_DB.prepare("DELETE FROM job_head WHERE id = 'caption:c1'").run();
  process.stdout.write(`${'the sweep, per job'.padEnd(28)} total ${String(read.written).padStart(28)}\n`);
  const reads = async (name: string, work: () => Promise<unknown>) => {
    read.read = 0;
    await work();
    process.stdout.write(`${name.padEnd(28)} rows read ${read.read}\n`);
  };
  await reads('summary', () => readSummary(env.REPORTS_DB, ['admin'], 'America/New_York', ['search']));
  await reads('list', () => readList(env.REPORTS_DB, env.SEARCH_DB, ['admin'], parseJobsQuery({})));
}

main().finally(() => mf.dispose());
