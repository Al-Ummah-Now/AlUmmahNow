import { isCountedJobState, isOpenJobState, type JobAttemptRow, type JobEvent, type JobEventCode, type JobEventRow, type JobHead, type JobState } from './model.ts';

export interface JobProjection {
  head: JobHead;
  /** The attempts this event opened or changed, oldest first */
  attempts: JobAttemptRow[];
  line: JobEventRow | null;
  /** False when the event changed nothing (a duplicate, or one that came late) */
  changed: boolean;
}

const STATE_CODES: Readonly<Record<JobState, JobEventCode>> = {
  queued: 'queued',
  waiting: 'waiting',
  running: 'started',
  retrying: 'retrying',
  cancelling: 'cancelling',
  succeeded: 'succeeded',
  skipped: 'skipped',
  failed: 'failed',
  dlq: 'dlq',
  cancelled: 'cancelled',
};

const SAME = ['scope', 'kind', 'item_id', 'channel_id', 'state', 'phase', 'reason', 'attempt', 'run', 'progress', 'next_run_ms', 'finished_ms', 'spend', 'run_cost', 'ref'] as const satisfies readonly (keyof JobHead)[];

/**
 * Folds one source change into a job. Pure: the caller stores what comes back.
 *
 * - The same change twice, or an older one, never changes the job. An older one sent by a worker still adds its line.
 * - A run is one press of the button: it ends once, and only a new run (Retry) can follow an end. A run counts once
 *   for throughput, whatever its deliveries. `dlq` after `failed` renames the end, it is not another one.
 * - An attempt is one try within a run. Attempts the source made before we saw them are not made up.
 */
export function projectJob(head: JobHead | null, event: JobEvent): JobProjection {
  const { job, at, seq, eid } = event;
  if (head) {
    const order = at - head.ord_at || seq - head.ord_seq;
    const repeat = eid === head.last_eid || (order === 0 && seq > 0);
    if (repeat || order < 0) {
      // The outbox is read in order, so an old position there was applied already. Between an outbox and a worker's
      // own event either can arrive late: the job keeps its newer state, the log keeps the line
      const late = !repeat && (seq === 0 || head.ord_seq === 0);
      return { head, attempts: [], line: late ? line(head, 'late', at, eid, job.phase ?? null, job.reason ?? null, null) : null, changed: false };
    }
  }

  const open = isOpenJobState(job.state);
  // Work again after an end, or another token from the source: a new run. An end followed by another end is the
  // same run seen again (the dead letter of a failure, a success that beat a cancel)
  const newRun = !!head && ((open && !isOpenJobState(head.state)) || (!!job.run && !!head.run && job.run !== head.run));
  const generation = head ? head.generation + (newRun ? 1 : 0) : 1;

  const given = Math.max(0, Math.trunc(job.attempt ?? 0));
  const attempt = newRun || !head ? given : Math.max(head.attempt, given);
  const running = job.state !== 'queued' && job.state !== 'waiting';
  // Waiting for its first delivery (attempt 0) is already the first attempt
  const attemptSeq = head ? head.attempt_seq + (newRun || (attempt > head.attempt && head.attempt > 0) ? 1 : 0) : 1;

  const was = head && !newRun ? head : null;
  const queued = job.state === 'queued' || job.state === 'retrying';
  const wasQueued = was?.state === 'queued' || was?.state === 'retrying';
  const updated = Math.max(job.updatedAt || at, was?.updated_ms ?? 0);
  const runCost = Math.max(0, Math.round(job.costMicros ?? 0));
  const before = head?.run_cost ?? 0;
  // A source that starts its own total again (a retry that clears the row) has spent the new total on top
  const grew = job.costMicros === undefined ? 0 : runCost >= before ? runCost - before : runCost;

  const next: JobHead = {
    id: job.id,
    scope: job.scope ?? 'admin',
    src: job.src,
    pipeline: job.pipeline,
    kind: job.kind,
    item_kind: job.item?.kind ?? head?.item_kind ?? null,
    item_id: job.item?.id ?? head?.item_id ?? null,
    channel_id: job.channelId ?? head?.channel_id ?? null,
    state: job.state,
    phase: job.phase ?? null,
    reason: job.reason ?? null,
    generation,
    attempt,
    max_attempts: job.maxAttempts ?? head?.max_attempts ?? null,
    attempt_seq: attemptSeq,
    revision: (head?.revision ?? 0) + 1,
    run: job.run ?? head?.run ?? null,
    progress: job.progress ?? (open ? (was?.progress ?? null) : null),
    created_ms: head ? Math.min(head.created_ms, job.createdAt || head.created_ms) : job.createdAt || updated,
    updated_ms: updated,
    queued_ms: queued ? (job.nextRunAt ?? (wasQueued ? was!.queued_ms : null) ?? (head ? updated : job.createdAt || updated)) : null,
    started_ms: job.startedAt ?? was?.started_ms ?? (running ? updated : null),
    finished_ms: open ? null : (job.finishedAt ?? was?.finished_ms ?? updated),
    next_run_ms: open ? (job.nextRunAt ?? null) : null,
    run_cost: job.costMicros === undefined ? before : runCost,
    spend: (head?.spend ?? 0) + grew,
    counted_gen: isCountedJobState(job.state) ? generation : (head?.counted_gen ?? 0),
    ref: job.ref ? JSON.stringify(job.ref) : (head?.ref ?? null),
    ord_at: at,
    ord_seq: seq,
    last_eid: eid,
  };

  // A row written again with nothing new in it (a thousand failed emails of one newsletter) costs no write
  if (was && SAME.every((k) => was[k] === next[k])) return { head: was, attempts: [], line: null, changed: false };

  const attempts: JobAttemptRow[] = [];
  // A try the source moved past without saying how it ended: the next delivery started, so it did not succeed
  if (head && attemptSeq > head.attempt_seq && isOpenJobState(head.state)) {
    attempts.push({ job_id: job.id, seq: head.attempt_seq, generation: head.generation, attempt: head.attempt, state: newRun ? 'cancelled' : 'failed', reason: head.reason ?? (newRun ? 'replaced' : null), started_ms: head.started_ms, finished_ms: head.state === 'retrying' ? head.updated_ms : updated });
  }
  const firstTry = !head || newRun;
  attempts.push({ job_id: job.id, seq: attemptSeq, generation, attempt, state: job.state, reason: next.reason, started_ms: running ? ((firstTry ? job.startedAt : null) ?? updated) : null, finished_ms: job.state === 'retrying' ? updated : next.finished_ms });

  return { head: next, attempts, line: line(next, codeOf(was, next, head === null), updated, eid, next.phase, next.reason, next.progress), changed: true };
}

function codeOf(was: JobHead | null, next: JobHead, first: boolean): JobEventCode {
  if (first && next.state === 'queued') return 'created';
  if (!was || was.state !== next.state || was.attempt !== next.attempt) return STATE_CODES[next.state];
  if (was.phase !== next.phase) return 'phase';
  if (was.progress !== next.progress) return 'progress';
  return STATE_CODES[next.state];
}

function line(head: JobHead, code: JobEventCode, at: number, eid: string, phase: string | null, reason: string | null, progress: number | null): JobEventRow {
  return { job_id: head.id, seq: head.attempt_seq, at_ms: at, eid, code, phase, reason, progress };
}
