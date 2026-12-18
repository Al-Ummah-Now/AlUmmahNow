/**
 * "Retry all failed" on the jobs dashboard: the failed jobs of one pipeline (owner decision, 13 December 2026), as
 * they were when the count was shown. Each becomes a command of its own, so one that fails says so by itself.
 */
import { JOB_BULK_MAX, JOB_BULK_PAGE as PAGE, JOB_BULK_PREVIEW_MINUTES, type JobBulkPreview, type JobBulkRun, type JobHead, type JobPipeline } from '@al-ummah/shared-types';
import type { AdminBindings } from '../../base/types';
import type { D1Database } from '../types';
import { actionBlock, commandInsert, sendCommands, type ActionHead, type ActionSettings } from './actions';

const PREVIEW_MS = JOB_BULK_PREVIEW_MINUTES * 60_000;

export interface BulkRow {
  id: string;
  actor_id: string;
  roles: string;
  pipeline: JobPipeline;
  channel_id: string | null;
  from_ms: number | null;
  cutoff_ms: number;
  total: number;
  state: 'preview' | 'queued' | 'running' | 'done' | 'failed';
  cursor: string | null;
  created_ms: number;
  updated_ms: number;
}
export interface BulkScope {
  pipeline: JobPipeline;
  channelId?: string;
  from?: number;
}

/** Child safety jobs never: only `admin` ones */
function failedWhere(b: { pipeline: string; channel_id: string | null; from_ms: number | null; cutoff_ms: number }, state: 'failed' | 'dlq'): { sql: string; args: (string | number)[] } {
  return {
    sql: `scope = 'admin' AND pipeline = ? AND state = ? AND updated_ms <= ?${b.channel_id ? ' AND channel_id = ?' : ''}${b.from_ms === null ? '' : ' AND updated_ms >= ?'}`,
    args: [b.pipeline, state, b.cutoff_ms, ...(b.channel_id ? [b.channel_id] : []), ...(b.from_ms === null ? [] : [b.from_ms])],
  };
}

/** Counts what would be retried, and keeps the question for ten minutes: the same jobs are retried that were counted. */
export async function previewBulk(db: D1Database, scope: BulkScope, actorId: string, roles: readonly string[], settings: ActionSettings, now = Date.now()): Promise<JobBulkPreview> {
  const b = { pipeline: scope.pipeline, channel_id: scope.channelId ?? null, from_ms: scope.from ?? null, cutoff_ms: now };
  const failed = failedWhere(b, 'failed');
  const dead = failedWhere(b, 'dlq');
  // Whether a job can be retried depends on its source, its kind and, for a few, on whether it kept what to retry with
  const [groups, letters] = await db.batch<{ src: string; kind: string; ref: string | null; n: number }>([
    db.prepare(`SELECT src, kind, MAX(ref) AS ref, COUNT(*) AS n FROM job_head WHERE ${failed.sql} GROUP BY src, kind`).bind(...failed.args),
    db.prepare(`SELECT '' AS src, '' AS kind, NULL AS ref, COUNT(*) AS n FROM job_head WHERE ${dead.sql}`).bind(...dead.args),
  ]);
  const skipped: JobBulkPreview['skipped'] = {};
  let count = 0;
  for (const g of groups?.results ?? []) {
    const block = actionBlock({ ...g, state: 'failed', pipeline: scope.pipeline, scope: 'admin' } as ActionHead, 'retry', roles, settings);
    if (!block) count += g.n;
    else {
      const why = block === 'permission' ? 'permission' : 'unsupported';
      skipped[why] = (skipped[why] ?? 0) + g.n;
    }
  }
  const kept = letters?.results?.[0]?.n ?? 0;
  if (kept) skipped.dead_letter = kept;
  if (count > JOB_BULK_MAX) {
    skipped.over_limit = count - JOB_BULK_MAX;
    count = JOB_BULK_MAX;
  }
  const id = crypto.randomUUID();
  await db
    .prepare("INSERT INTO job_bulk (id, actor_id, roles, pipeline, channel_id, from_ms, cutoff_ms, total, state, created_ms, updated_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'preview', ?, ?)")
    .bind(id, actorId, JSON.stringify(roles), b.pipeline, b.channel_id, b.from_ms, b.cutoff_ms, count, now, now)
    .run();
  return { id, pipeline: scope.pipeline, count, skipped, expiresAt: now + PREVIEW_MS };
}

export const readBulk = (db: D1Database, id: string): Promise<BulkRow | null> => db.prepare('SELECT * FROM job_bulk WHERE id = ?').bind(id).first<BulkRow>();

export async function bulkView(db: D1Database, b: BulkRow, now = Date.now()): Promise<JobBulkRun> {
  const { results } = await db.prepare('SELECT state, COUNT(*) AS n FROM job_command WHERE bulk_id = ? GROUP BY state').bind(b.id).all<{ state: string; n: number }>();
  const n = Object.fromEntries((results ?? []).map((r) => [r.state, r.n])) as Record<string, number | undefined>;
  const open = (n.queued ?? 0) + (n.running ?? 0);
  const state: JobBulkRun['state'] = b.state === 'preview' ? (now - b.created_ms > PREVIEW_MS ? 'expired' : 'preview') : b.state === 'done' && open ? 'running' : b.state;
  return { id: b.id, pipeline: b.pipeline, state, total: b.total, queued: open, done: n.done ?? 0, rejected: n.rejected ?? 0, failed: n.failed ?? 0 };
}

/** One page of a run: up to 50 jobs become commands. True when there is more. */
export async function runBulk(env: AdminBindings, id: string, settings: ActionSettings, now = Date.now()): Promise<boolean> {
  const db = env.REPORTS_DB;
  const b = await db.prepare("UPDATE job_bulk SET state = 'running', updated_ms = ? WHERE id = ? AND state IN ('queued', 'running') RETURNING *").bind(now, id).first<BulkRow>();
  if (!b) return false;
  const roles = JSON.parse(b.roles) as string[];
  const { sql, args } = failedWhere(b, 'failed');
  const after = b.cursor ? (JSON.parse(b.cursor) as [number, string]) : null;
  const made = (await db.prepare('SELECT COUNT(*) AS n FROM job_command WHERE bulk_id = ?').bind(id).first<{ n: number }>())?.n ?? 0;
  const { results } = await db
    .prepare(`SELECT * FROM job_head WHERE ${sql}${after ? ' AND (updated_ms, id) < (?, ?)' : ''} ORDER BY updated_ms DESC, id DESC LIMIT ?`)
    .bind(...args, ...(after ?? []), PAGE)
    .all<JobHead>();
  const page = results ?? [];
  const jobs = page.filter((h) => !actionBlock(h, 'retry', roles, settings)).slice(0, Math.max(0, b.total - made));
  // The id names the job, so a page that runs twice makes its commands once
  const commands = jobs.map((h) => ({ id: `${id}:${h.id}`, actorId: b.actor_id, key: `${id}:${h.id}`, jobId: h.id, action: 'retry' as const, generation: h.generation, roles, bulkId: id }));
  const last = page.at(-1);
  const more = page.length === PAGE && made + commands.length < b.total;
  await db.batch([
    ...commands.map((c) => commandInsert(db, c, now)),
    db.prepare('UPDATE job_bulk SET state = ?, cursor = ?, updated_ms = ? WHERE id = ?').bind(more ? 'running' : 'done', last ? JSON.stringify([last.updated_ms, last.id]) : b.cursor, now, id),
  ]);
  await sendCommands(env, commands.map((c) => c.id));
  return more;
}
