/** admin-api cron dispatch: one Worker, two schedules (wrangler triggers.crons). */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index';

function recordingDb() {
  const sql: string[] = [];
  const stmt = (q: string) => {
    const s = {
      bind: () => s,
      all: async () => (sql.push(q), { results: [] }),
      run: async () => (sql.push(q), { meta: { changes: 0 } }),
      first: async () => (sql.push(q), null),
    };
    return s;
  };
  return { sql, db: { prepare: stmt, batch: async (list: unknown[]) => list.map(() => ({ meta: { changes: 0 } })) } };
}

// A fixed clock: the 5-minute cron also runs the hourly jobs in the first five minutes of each UTC hour, so Date.now()
// made this test fail whenever CI happened to run at hh:00-hh:04.
const HALF_PAST = Date.parse('2026-12-01T10:30:00Z');
const TOP_OF_HOUR = Date.parse('2026-12-01T10:00:00Z');

async function runCron(cron: string, scheduledTime = HALF_PAST) {
  const { sql, db } = recordingDb();
  const pending: Promise<unknown>[] = [];
  await worker.scheduled({ cron, scheduledTime } as never, { REPORTS_DB: db } as never, { waitUntil: (p: Promise<unknown>) => void pending.push(p) } as never);
  await Promise.all(pending);
  return sql.join('\n');
}

describe('cron dispatch', () => {
  it('03:17 UTC starts the errors purge run (error data retention) only', async () => {
    const sql = await runCron('17 3 * * *');
    // The steps themselves run in the run (lib/retention-purge.ts, tested in retention-purge.test.ts)
    assert.match(sql, /INSERT INTO retention_purge_runs/);
    assert.doesNotMatch(sql, /auth_moderation_requests/);
  });

  it('every 5 minutes reads the status of open requests to auth only', async () => {
    const sql = await runCron('*/5 * * * *');
    assert.match(sql, /auth_moderation_requests/);
    assert.doesNotMatch(sql, /error_/);
    // Open purge runs that went quiet move on; no new run starts off the hour
    assert.match(sql, /FROM retention_purge_runs WHERE status IN \('queued', 'running'\) AND updated_at < \?/);
    assert.doesNotMatch(sql, /INSERT INTO retention_purge_runs/);
  });

  it('the 5-minute tick at the top of the hour also runs the needs-action sweep', async () => {
    const sql = await runCron('*/5 * * * *', TOP_OF_HOUR);
    assert.match(sql, /auth_moderation_requests/);
    assert.match(sql, /error_actions/);
    // The hourly restorable purge run
    assert.match(sql, /INSERT INTO retention_purge_runs/);
  });
});
