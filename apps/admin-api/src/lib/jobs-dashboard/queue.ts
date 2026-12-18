/**
 * Consumer of al-ummah-now-jobs[-env] and its DLQ: the jobs projection's own work (docs/admin/JOBS-DASHBOARD.md).
 * One delivery at a time (max_concurrency 1), so changes are applied in order.
 *
 * A message that gives up is kept in job_quarantine and flagged on the Errors page; Retry there reads it again.
 * An outbox that reads again by itself resolves the flag. The projection failing never touches the jobs themselves.
 */
import { isJobPipeline, isJobState, JOB_SOURCE_DBS, newErrorRef, scrubEvent, type JobEvent, type JobsQueueMessage, type JobSourceDb } from '@al-ummah/shared-types';
import type { AdminBindings } from '../../base/types';
import { backoffSeconds, type QueueMessageLike } from '../contact-mail-queue';
import { resolveActionItems } from '../errors-store';
import { logger } from '../logger';
import { applyAndTell, boundSources, drainOutbox, sweepJobs } from './project';
import { readActionSettings, rerunCommand, runCommand } from './actions';
import { runBulk } from './bulk';

const QUEUE = 'al-ummah-now-jobs';
export const isJobsQueue = (name: string): boolean => name === QUEUE || name.startsWith(`${QUEUE}-`);
const isDlq = (name: string): boolean => name.startsWith(`${QUEUE}-dlq`);
export const PROJECTION_ACTION = 'jobs-projection';

type Message = QueueMessageLike<JobsQueueMessage>;

const validEvent = (e: JobEvent | undefined): e is JobEvent =>
  !!e && typeof e.eid === 'string' && Number.isFinite(e.at) && !!e.job && typeof e.job.id === 'string' && e.job.id.length <= 300 && isJobPipeline(e.job.pipeline) && isJobState(e.job.state);

export async function consumeJobs(batch: { queue: string; messages: readonly QueueMessageLike<unknown>[] }, env: AdminBindings): Promise<void> {
  const messages = batch.messages as readonly Message[];
  if (isDlq(batch.queue)) return consumeDead(messages, env);

  const pokes = new Map<JobSourceDb, Message[]>();
  const events: Message[] = [];
  const commands: Message[] = [];
  for (const m of messages) {
    const body = m.body;
    if (body?.v !== 1) {
      logger.error('[Jobs] Message of an unknown version dropped', { id: m.id });
      m.ack();
    } else if (body.type === 'poke' && JOB_SOURCE_DBS.includes(body.db)) {
      pokes.set(body.db, [...(pokes.get(body.db) ?? []), m]);
    } else if (body.type === 'event' && validEvent(body.event)) {
      events.push(m);
    } else if ((body.type === 'command' || body.type === 'bulk') && typeof body.id === 'string') {
      commands.push(m);
    } else if (body.type === 'sweep') {
      await settle([m], 'sweep', async () => {
        const out = await sweepJobs(env.REPORTS_DB);
        if (out.jobs) logger.info('[Jobs] Past jobs dropped', { ...out });
        if (out.more) await env.JOBS_QUEUE?.send({ v: 1, type: 'sweep' }, { contentType: 'json' });
      });
    } else {
      logger.error('[Jobs] Unreadable message dropped', { id: m.id });
      m.ack();
    }
  }
  if (events.length) {
    await settle(events, 'event', () => applyAndTell(env, events.map((m) => ({ op: 'event' as const, event: (m.body as Extract<JobsQueueMessage, { type: 'event' }>).event }))));
  }
  for (const [db, list] of pokes) {
    await settle(list, `outbox ${db}`, async () => {
      const out = await drainOutbox(env, db);
      if (out.more) await env.JOBS_QUEUE?.send({ v: 1, type: 'poke', db }, { contentType: 'json' });
      if (out.recovered) await settleJobsFlag(env, PROJECTION_ACTION);
    });
  }
  // After the changes: an action is checked against the job as it is now
  for (const m of commands) {
    const { type, id } = m.body as Extract<JobsQueueMessage, { type: 'command' | 'bulk' }>;
    await settle([m], type, () => (type === 'command' ? command(env, id) : bulk(env, id)));
  }
}

export const commandFlag = (id: string): string => `job-command:${id}`.slice(0, 160);

async function command(env: AdminBindings, id: string): Promise<void> {
  const outcome = await runCommand(env, id);
  if (outcome === 'gone') return;
  if (outcome !== 'failed') return settleJobsFlag(env, commandFlag(id));
  const row = await env.REPORTS_DB.prepare('SELECT job_id, action FROM job_command WHERE id = ?').bind(id).first<{ job_id: string; action: string }>();
  const cancel = row?.action === 'cancel';
  await flagJobs(env, {
    key: commandFlag(id),
    title: cancel ? 'A job could not be cancelled' : 'A job could not be retried',
    message: `The ${cancel ? 'Cancel' : 'Retry'} asked for on the jobs page did not get through to the job. Retry sends it again.`,
    itemId: row?.job_id ?? id,
    itemUrl: `/operations/jobs?job=${encodeURIComponent(row?.job_id ?? '')}`,
    handler: 'job-command',
    args: { id },
  });
}

async function bulk(env: AdminBindings, id: string): Promise<void> {
  if (await runBulk(env, id, await readActionSettings(env))) await env.JOBS_QUEUE!.send({ v: 1, type: 'bulk', id }, { contentType: 'json' });
}

/** Retry of "A job could not be retried / cancelled" */
export async function retryCommand(env: AdminBindings, id: string): Promise<{ ok: boolean; gone: boolean }> {
  const out = await rerunCommand(env, id);
  return { ok: out === 'queued', gone: out === 'gone' };
}

/** Runs the work behind some messages: all done, or all again after a wait. */
async function settle(messages: readonly Message[], what: string, work: () => Promise<unknown>): Promise<void> {
  try {
    await work();
    for (const m of messages) m.ack();
  } catch (error) {
    const attempt = Math.max(...messages.map((m) => m.attempts));
    logger.warn('[Jobs] Delivery failed; it runs again', { what, attempt, error });
    for (const m of messages) m.retry({ delaySeconds: backoffSeconds(m.attempts) });
  }
}

async function consumeDead(messages: readonly Message[], env: AdminBindings): Promise<void> {
  for (const m of messages) {
    try {
      await env.REPORTS_DB.prepare('INSERT OR IGNORE INTO job_quarantine (id, message, at_ms) VALUES (?, ?, ?)').bind(m.id, JSON.stringify(m.body), Date.now()).run();
      const body = m.body;
      if (body?.type === 'poke') {
        await env.REPORTS_DB.prepare("INSERT INTO job_source (name, read_ms, error) VALUES (?, 0, 'gave_up') ON CONFLICT (name) DO UPDATE SET error = 'gave_up'").bind(body.db).run();
      }
      await flagJobs(env, {
        key: PROJECTION_ACTION,
        title: 'The jobs dashboard is behind',
        message: 'Changes of background jobs could not be read into the jobs dashboard. The jobs themselves are not affected.',
        itemId: 'projection',
        itemUrl: '/operations/jobs',
        handler: PROJECTION_ACTION,
        args: {},
      });
      m.ack();
    } catch (error) {
      logger.error('[Jobs] Dead letter not kept; it stays in the queue', { id: m.id, error });
      m.retry({ delaySeconds: backoffSeconds(m.attempts) });
    }
  }
}

export interface JobsFlag {
  key: string;
  title: string;
  message: string;
  itemId: string;
  itemUrl: string;
  handler: string;
  args: Record<string, string>;
}
/** Puts one failure of the dashboard's own work on the Errors page. Written straight to the store: its queue may be what failed. */
export async function flagJobs(env: AdminBindings, flag: JobsFlag): Promise<void> {
  const occurredAt = new Date().toISOString();
  const event = scrubEvent({
    app: 'admin-api',
    kind: 'action',
    ref: newErrorRef(),
    message: flag.message,
    environment: env.ENVIRONMENT,
    occurredAt,
    action: { key: flag.key, title: flag.title, source: 'queue', version: occurredAt, itemType: 'job', itemId: flag.itemId, itemUrl: flag.itemUrl, retry: { kind: 'builtin', handler: flag.handler, args: flag.args } },
  });
  if (!event) return;
  // Imported lazily: the errors pipeline imports lib/errors-actions.ts, which imports this folder
  const { ingestAndAlert } = await import('../../endpoints/errors/ErrorsIngest');
  await ingestAndAlert(env, [event]);
}
export async function settleJobsFlag(env: AdminBindings, key: string, now = new Date()): Promise<void> {
  await resolveActionItems(env.REPORTS_DB, env.ENVIRONMENT || 'development', [{ key, version: now.toISOString() }], now);
}

/** Retry of "The jobs dashboard is behind": puts what was set aside back on the queue and reads every outbox. */
export async function retryProjection(env: AdminBindings): Promise<{ ok: boolean; requeued: number }> {
  if (!env.JOBS_QUEUE) return { ok: false, requeued: 0 };
  const { results } = await env.REPORTS_DB.prepare('SELECT id, message FROM job_quarantine ORDER BY at_ms LIMIT 90').all<{ id: string; message: string }>();
  const rows = results ?? [];
  const events = rows.map((r) => JSON.parse(r.message) as JobsQueueMessage).filter((m) => m?.v === 1 && m.type !== 'poke');
  const bodies: JobsQueueMessage[] = [...events, ...boundSources(env).map((db) => ({ v: 1 as const, type: 'poke' as const, db }))];
  await env.JOBS_QUEUE.sendBatch(bodies.map((body) => ({ body, contentType: 'json' as const })));
  if (rows.length) await env.REPORTS_DB.prepare(`DELETE FROM job_quarantine WHERE id IN (${rows.map(() => '?').join(', ')})`).bind(...rows.map((r) => r.id)).run();
  return { ok: true, requeued: rows.length };
}
