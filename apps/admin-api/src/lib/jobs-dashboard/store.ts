/**
 * Writes of the jobs projection (migration 0068): folds changes into job_head, job_attempt and job_event.
 * Counts and spend follow job_head through triggers, in the same write. Runs on the jobs queue only, one
 * batch at a time; the revision check catches a second writer all the same.
 */
import { projectJob, readJobRow, jobSource, type JobAttemptRow, type JobEvent, type JobEventRow, type JobHead, type JobScope } from '@al-ummah/shared-types';
import { DELETED_USER_ID } from '../moderation/reportMeta';
import type { D1Database, D1PreparedStatement } from '../types';

/** One thing to apply, in order: a change, or a source row that is gone (`erase`: whatever the source's rows mean by it) */
export type JobOp = { op: 'event'; event: JobEvent } | { op: 'removed'; id: string; src: string; at: number; seq: number; eid: string; erase?: boolean };

export interface JobHint {
  id: string;
  scope: JobScope;
  revision: number;
}

export class JobConflict extends Error {
  constructor() {
    super('A job changed while its change was being applied');
    this.name = 'JobConflict';
  }
}

const HEAD_COLUMNS = [
  'id', 'scope', 'src', 'pipeline', 'kind', 'item_kind', 'item_id', 'channel_id', 'state', 'phase', 'reason', 'generation', 'attempt', 'max_attempts', 'attempt_seq', 'revision',
  'run', 'progress', 'created_ms', 'updated_ms', 'queued_ms', 'started_ms', 'finished_ms', 'next_run_ms', 'run_cost', 'spend', 'counted_gen', 'ref', 'ord_at', 'ord_seq', 'last_eid',
] as const satisfies readonly (keyof JobHead)[];
const UPSERT = `INSERT INTO job_head (${HEAD_COLUMNS.join(', ')}) VALUES (${HEAD_COLUMNS.map((_, i) => `?${i + 1}`).join(', ')})
  ON CONFLICT (id) DO UPDATE SET ${HEAD_COLUMNS.filter((c) => c !== 'id').map((c) => `${c} = excluded.${c}`).join(', ')}
  WHERE job_head.revision = ?${HEAD_COLUMNS.length + 1}`;

/** D1 takes 100 bound values a statement */
const IDS = 90;
const chunks = <T>(list: readonly T[], size: number): T[][] => Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));

export async function readHeads(db: D1Database, ids: readonly string[]): Promise<Map<string, JobHead>> {
  const out = new Map<string, JobHead>();
  for (const part of chunks([...new Set(ids)], IDS)) {
    const { results } = await db.prepare(`SELECT * FROM job_head WHERE id IN (${part.map(() => '?').join(', ')})`).bind(...part).all<JobHead>();
    for (const row of results ?? []) out.set(row.id, row);
  }
  return out;
}

/** Work that erases an item or a channel takes the item's jobs with it: their logs name it */
const ERASES: Readonly<Record<string, 'video' | 'channel'>> = { 'video.purge': 'video', 'channel.purge': 'channel' };

/**
 * Applies `ops` in order. The same op twice is applied once. Returns a hint for each job that changed.
 * A job that ends twice in one list, or is removed and starts again, is written in rounds, so every end is counted.
 */
export async function applyJobOps(db: D1Database, ops: readonly JobOp[]): Promise<JobHint[]> {
  const hints = new Map<string, JobHint>();
  let rest = [...ops];
  while (rest.length) {
    const heads = await readHeads(db, rest.map((o) => (o.op === 'event' ? o.event.job.id : o.id)));
    const before = new Map([...heads].map(([id, h]) => [id, { revision: h.revision, counted: h.counted_gen }]));
    const attempts = new Map<string, JobAttemptRow>();
    const lines: JobEventRow[] = [];
    const changed = new Set<string>();
    const closed = new Set<string>();
    const later: JobOp[] = [];
    const writes: D1PreparedStatement[] = [];
    const erased: D1PreparedStatement[] = [];

    for (const op of rest) {
      const id = op.op === 'event' ? op.event.job.id : op.id;
      if (closed.has(id)) {
        later.push(op);
        continue;
      }
      const head = heads.get(id) ?? null;
      let event: JobEvent;
      if (op.op === 'removed') {
        const means = op.erase ? 'erase' : (jobSource(op.src)?.removed ?? 'keep');
        if (!head || means === 'keep') continue;
        if (means === 'erase') {
          if (changed.has(id)) {
            later.push(op);
          } else {
            erased.push(db.prepare('DELETE FROM job_head WHERE id = ?').bind(id));
            hints.set(id, { id, scope: head.scope, revision: head.revision + 1 });
          }
          closed.add(id);
          continue;
        }
        event = { eid: op.eid, at: op.at, seq: op.seq, job: { id, src: head.src, pipeline: head.pipeline, kind: head.kind, scope: head.scope, state: 'succeeded', attempt: head.attempt, createdAt: head.created_ms, updatedAt: op.at, finishedAt: op.at } };
      } else {
        event = op.event;
      }
      const out = projectJob(head, event);
      // A run that ended in this round is written before the next one starts: the triggers count the row as it is written
      if (out.changed && changed.has(id) && out.head.generation > head!.generation && head!.counted_gen > (before.get(id)?.counted ?? 0)) {
        closed.add(id);
        later.push(op);
        continue;
      }
      if (out.line) lines.push(out.line);
      if (!out.changed) continue;
      heads.set(id, out.head);
      changed.add(id);
      for (const a of out.attempts) {
        const key = `${a.job_id}\n${a.seq}`;
        const had = attempts.get(key);
        attempts.set(key, had ? { ...a, started_ms: had.started_ms ?? a.started_ms } : a);
      }
      const erases = event.job.state === 'succeeded' ? ERASES[event.job.kind] : undefined;
      if (erases && event.job.src === 'admin' && event.job.item) {
        const target = event.job.item.id;
        erased.push(db.prepare('DELETE FROM job_head WHERE item_id = ?1 AND item_kind = ?2 AND id <> ?3').bind(target, erases, id));
        if (erases === 'channel') erased.push(db.prepare('DELETE FROM job_head WHERE channel_id = ?1 AND id <> ?2').bind(target, id));
      }
    }

    const headWrites = [...changed].map((id) => {
      const h = heads.get(id)!;
      // The revision grows by one per change; the row must still be the one that was read
      return db.prepare(UPSERT).bind(...HEAD_COLUMNS.map((c) => h[c]), before.get(id)?.revision ?? 0);
    });
    writes.push(...headWrites);
    for (const part of chunks([...attempts.values()], 12)) {
      writes.push(
        db
          .prepare(
            `INSERT INTO job_attempt (job_id, seq, generation, attempt, state, reason, started_ms, finished_ms) VALUES ${part.map(() => '(?, ?, ?, ?, ?, ?, ?, ?)').join(', ')}
             ON CONFLICT (job_id, seq) DO UPDATE SET attempt = excluded.attempt, state = excluded.state, reason = excluded.reason, started_ms = COALESCE(job_attempt.started_ms, excluded.started_ms), finished_ms = excluded.finished_ms`,
          )
          .bind(...part.flatMap((a) => [a.job_id, a.seq, a.generation, a.attempt, a.state, a.reason, a.started_ms, a.finished_ms])),
      );
    }
    for (const part of chunks(lines, 12)) {
      writes.push(
        db
          .prepare(`INSERT OR IGNORE INTO job_event (job_id, seq, at_ms, eid, code, phase, reason, progress) VALUES ${part.map(() => '(?, ?, ?, ?, ?, ?, ?, ?)').join(', ')}`)
          .bind(...part.flatMap((l) => [l.job_id, l.seq, l.at_ms, l.eid, l.code, l.phase, l.reason, l.progress])),
      );
    }
    writes.push(...erased);
    if (writes.length) {
      const results = await db.batch(writes);
      if (headWrites.some((_, i) => !(results[i]?.meta as { changes?: number } | undefined)?.changes)) throw new JobConflict();
    }
    for (const id of changed) {
      const h = heads.get(id)!;
      hints.set(id, { id, scope: h.scope, revision: h.revision });
    }
    rest = later;
  }
  return [...hints.values()];
}

export interface OutboxRow {
  seq: number;
  src: string;
  id: string;
  op: 'u' | 'd';
  snap: string | null;
  at: number;
}

/** Outbox rows as ops; `unread` counts rows no adapter could read. */
export function outboxOps(name: string, rows: readonly OutboxRow[]): { ops: JobOp[]; unread: OutboxRow[] } {
  const ops: JobOp[] = [];
  const unread: OutboxRow[] = [];
  for (const r of rows) {
    const eid = `${name}:${r.seq}:${r.at}`;
    if (r.op === 'd') {
      ops.push({ op: 'removed', id: `${r.src}:${r.id}`, src: r.src, at: r.at, seq: r.seq, eid });
      continue;
    }
    const job = r.snap ? readJobRow(r.src, r.id, r.snap, r.at) : null;
    // An erased account: its admin jobs stay at their source under a placeholder, their copies here go
    if (job?.src === 'admin' && job.item?.kind === 'user' && job.item.id === DELETED_USER_ID) ops.push({ op: 'removed', id: job.id, src: r.src, at: r.at, seq: r.seq, eid, erase: true });
    else if (job) ops.push({ op: 'event', event: { eid, at: r.at, seq: r.seq, job } });
    else if (!jobSource(r.src)) unread.push(r);
  }
  return { ops, unread };
}

