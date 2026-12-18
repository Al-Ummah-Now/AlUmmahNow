/** The jobs dashboard over real migrations: the four source databases with their outbox triggers, and a jobs queue. */
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Hono } from 'hono';
import type { JobHead, JobsQueueMessage } from '@al-ummah/shared-types';
import type { AdminBindings } from '../src/base/types';
import { consumeJobs } from '../src/lib/jobs-dashboard/queue';
import { drainOutbox, boundSources } from '../src/lib/jobs-dashboard/project';
import jobsRouter from '../src/routers/jobs.router';
import { sqliteD1 } from './d1-sqlite';

const files = (dir: string) => readdirSync(join(process.cwd(), 'migrations', dir)).filter((f) => f.endsWith('.sql')).sort().map((f) => join(dir, f));

export interface Harness {
  env: AdminBindings & { REPORTS_DB: D1Database; SEARCH_DB: D1Database; COSTS_DB: D1Database; STATUS_DB: D1Database };
  sent: JobsQueueMessage[];
  live: { topic: string; events: Record<string, unknown>[] }[];
  /** Reads every outbox into the projection */
  drain(now?: number): Promise<void>;
  /** Hands the queue's messages to the consumer until none are left */
  deliver(options?: { attempts?: number }): Promise<{ retried: number }>;
  head(id: string): Promise<JobHead | null>;
  heads(): Promise<JobHead[]>;
  get(path: string, role?: string): Promise<{ status: number; body: any }>;
  post(path: string, body?: unknown, options?: { role?: string; key?: string; method?: string }): Promise<{ status: number; body: any }>;
}

/** Inserts a row, with something harmless in each column the table insists on. */
export async function put(db: D1Database, table: string, row: Record<string, unknown>): Promise<void> {
  const { results } = await db.prepare('SELECT name, type, "notnull" AS needed, dflt_value AS fallback FROM pragma_table_info(?)').bind(table).all<{ name: string; type: string; needed: number; fallback: unknown }>();
  const full: Record<string, unknown> = { ...row };
  for (const c of results) if (c.needed && c.fallback === null && !(c.name in full)) full[c.name] = /INT|REAL/i.test(c.type) ? 0 : '';
  const names = Object.keys(full);
  await db.prepare(`INSERT INTO ${table} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).bind(...names.map((n) => full[n])).run();
}
export async function change(db: D1Database, table: string, where: Record<string, unknown>, set: Record<string, unknown>): Promise<void> {
  await db.prepare(`UPDATE ${table} SET ${Object.keys(set).map((k) => `${k} = ?`).join(', ')} WHERE ${Object.keys(where).map((k) => `${k} = ?`).join(' AND ')}`).bind(...Object.values(set), ...Object.values(where)).run();
}

export async function jobsHarness(extra: Partial<AdminBindings> = {}): Promise<Harness> {
  const search = sqliteD1(files('../../api-videos/migrations/search'));
  const reports = sqliteD1();
  const costs = sqliteD1(files('../../cost-monitor/migrations'));
  const status = sqliteD1(files('../../status/migrations'));
  for (const db of [search, reports, costs, status]) {
    await db.prepare('PRAGMA ignore_check_constraints = 1').run();
    await db.prepare('PRAGMA foreign_keys = OFF').run();
  }
  const sent: JobsQueueMessage[] = [];
  const live: Harness['live'] = [];
  const env = {
    REPORTS_DB: reports,
    SEARCH_DB: search,
    COSTS_DB: costs,
    STATUS_DB: status,
    ENVIRONMENT: 'test',
    JOBS_QUEUE: {
      send: async (m: JobsQueueMessage) => void sent.push(structuredClone(m)),
      sendBatch: async (list: { body: JobsQueueMessage }[]) => void sent.push(...list.map((m) => structuredClone(m.body))),
    },
    ...extra,
  } as unknown as Harness['env'];
  const app = new Hono<{ Bindings: AdminBindings; Variables: { auth: never } }>();
  app.use('*', async (c, next) => {
    c.set('auth', { userId: `u-${c.req.header('x-role')}`, email: null, roles: [c.req.header('x-role')!] } as never);
    await next();
  });
  app.route('/api/ops/jobs', jobsRouter as never);
  const call = async (path: string, init: RequestInit) => {
    const res = await app.request(`/api/ops/jobs${path.replace(/^\/(?=\?|$)/, '')}`, init, env);
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  return {
    env,
    sent,
    live,
    drain: async (now) => {
      for (const name of boundSources(env)) await drainOutbox(env, name, now);
      // Changes are ordered by the database's clock: on D1 a drain takes longer than a tick of it, here it may not
      await new Promise((done) => setTimeout(done, 2));
    },
    deliver: async ({ attempts = 1 } = {}) => {
      let retried = 0;
      for (let round = 0; sent.length && round < 50; round++) {
        const messages = sent.splice(0, 10).map((body, i) => ({ id: `m${round}-${i}`, body, attempts, ack() {}, retry() { retried++; } }));
        await consumeJobs({ queue: 'al-ummah-now-jobs', messages }, env);
      }
      return { retried };
    },
    head: (id) => reports.prepare('SELECT * FROM job_head WHERE id = ?').bind(id).first<JobHead>(),
    heads: async () => (await reports.prepare('SELECT * FROM job_head ORDER BY id').all<JobHead>()).results,
    get: (path, role = 'admin') => call(path, { headers: { 'x-role': role } }),
    post: (path, body = {}, { role = 'admin', key = crypto.randomUUID(), method = 'POST' } = {}) => call(path, { method, body: JSON.stringify(body), headers: { 'x-role': role, 'Content-Type': 'application/json', 'Idempotency-Key': key } }),
  };
}
