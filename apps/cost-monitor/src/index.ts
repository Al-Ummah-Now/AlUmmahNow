/**
 * al-ummah-cost-monitor: the scheduled collector of platform analytics and costs for the videos
 * admin (docs/admin/LIVE_OPS.md Part A, docs/cost-monitoring/README.md §7, COST-1).
 * No public route and no workers.dev URL: it only runs on its crons and its queue.
 *
 *   10 * * * *   hourly: plans collection (Cloudflare GraphQL → ops_hourly, rollup, thresholds),
 *                today's Containers usage and Bunny charges
 *   30 3 * * *   daily: plans discovery + yesterday's final rollup + retention, and yesterday's
 *                Containers, Bunny and Resend
 *
 * The crons only enqueue jobs on COST_JOBS_QUEUE; queue() runs them with retry, backoff and a DLQ,
 * and a job that gives up is flagged on the admin Errors page (src/jobs.ts).
 */
import { withLogging } from '@al-ummah/logger';
import { withTenancy } from '@al-ummah/tenancy/worker';
import { runDaily, runHourly, type CollectorEnv } from './collect';
import { recordSourceDay } from './accuracy';
import { consumeJobs, planJobs, runProductJob, type JobOutcome, type JobRunner, type QueueMessageLike } from './jobs';

export const DAILY_CRON = '30 3 * * *';

/** Runs any job: collection and rollup (collect.ts) or a product pull (jobs.ts). */
export const runJob: JobRunner = async (job, env, ctx, fetchImpl, progress): Promise<JobOutcome> => {
  const at = new Date(job.at);
  const e = env as CollectorEnv;
  if (job.job === 'hourly') {
    const o = await runHourly(e, ctx, at, fetchImpl);
    await recordOpsDay(e, at, o.status, o.error).catch(() => undefined);
    if (o.status === 'failed') return { status: 'failed', detail: `hourly collection failed: ${o.error ?? 'no reason recorded'}` };
    return { status: o.status === 'skipped' ? 'skipped' : 'ok', rows: o.rows, detail: o.status === 'partial' ? 'some datasets failed' : undefined };
  }
  if (job.job === 'daily') {
    const o = await runDaily(e, at, fetchImpl);
    // Yesterday's Cloudflare figures, read through the day and rolled up after it closed, are final
    if (o.status !== 'failed') {
      await e.COSTS_DB.prepare("UPDATE cost_source_days SET state = 'final', updated_at = ? WHERE source = 'cloudflare_ops' AND day = ? AND state = 'measured'")
        .bind(new Date().toISOString(), new Date(at.getTime() - 86_400_000).toISOString().slice(0, 10))
        .run()
        .catch(() => undefined);
    }
    return o.status === 'failed' ? { status: 'failed', detail: 'daily rollup failed' } : { status: 'ok', rows: o.rolled };
  }
  return runProductJob(job, env, fetchImpl, new Date(), progress);
};

/** Cloudflare's answers to a token without the permission (or for another account). */
const REFUSED = /HTTP 40[13]\b|\b10000\b|authenticat|not authori[sz]ed|unauthori[sz]ed|permission|forbidden|empty accounts/i;

/** What the hourly collection could read today: measured, or no access with why. */
async function recordOpsDay(e: CollectorEnv, at: Date, status: string, error: string | undefined): Promise<void> {
  const day = at.toISOString().slice(0, 10);
  const accountId = e.CLOUDFLARE_ACCOUNT_ID ?? '';
  if (status === 'skipped') return recordSourceDay(e.COSTS_DB, { source: 'cloudflare_ops', accountId, day, state: 'no_access', credential: 'cloudflare', reason: 'no_token' }, new Date());
  if (status === 'failed' && error && REFUSED.test(error)) {
    const reason = /HTTP 401|authenticat|invalid/i.test(error) ? 'invalid' : /account/i.test(error) ? 'wrong_account' : 'missing_permission';
    return recordSourceDay(e.COSTS_DB, { source: 'cloudflare_ops', accountId, day, state: 'no_access', credential: 'cloudflare', reason, permission: reason === 'missing_permission' ? 'analytics' : null, detail: error }, new Date());
  }
  if (status === 'ok' || status === 'partial') return recordSourceDay(e.COSTS_DB, { source: 'cloudflare_ops', accountId, day, state: 'measured', credential: 'cloudflare' }, new Date());
}

async function scheduled(controller: ScheduledController, env: CollectorEnv, ctx: ExecutionContext): Promise<void> {
  const cron = controller.cron === DAILY_CRON ? 'daily' : 'hourly';
  ctx.waitUntil(planJobs(cron, new Date(controller.scheduledTime), env, ctx, runJob));
}

async function queue(batch: { queue: string; messages: readonly QueueMessageLike<unknown>[] }, env: CollectorEnv, ctx: ExecutionContext): Promise<void> {
  await consumeJobs(batch, env, ctx, runJob);
}

/** Nothing is served: the worker has no route; a service binding gets a plain 404. */
function fetch(): Response {
  return new Response('Not found', { status: 404 });
}

// Costs are the platform's own, not one brand's
export default withTenancy(withLogging({ fetch, scheduled, queue } as never), { platform: true });
