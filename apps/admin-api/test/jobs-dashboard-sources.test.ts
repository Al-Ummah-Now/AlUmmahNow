/** Every source table of the jobs dashboard, driven through its real outbox triggers into the projection. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { change, jobsHarness, put } from './jobs-dashboard-env';

const T0 = '2026-12-13T10:00:00.000Z';
const T1 = '2026-12-13T10:01:00.000Z';
const T2 = '2026-12-13T10:05:00.000Z';

interface Case {
  db: 'SEARCH_DB' | 'REPORTS_DB' | 'COSTS_DB' | 'STATUS_DB';
  table: string;
  key: Record<string, string>;
  /** The job's id in the projection */
  id: string;
  pipeline: string;
  /** Columns at first, and the state they read as (null: no job yet) */
  first: [Record<string, unknown>, string | null];
  then: [Record<string, unknown>, string, (string | null)?][];
}

const CASES: Record<string, Case> = {
  admin: { db: 'SEARCH_DB', table: 'admin_jobs', key: { id: 'j1' }, id: 'admin:j1', pipeline: 'admin', first: [{ kind: 'video.purge', target_kind: 'video', target_id: 'v1', status: 'queued', created_at: T0, updated_at: T0 }, 'queued'], then: [[{ status: 'running', attempts: 1, updated_at: T1 }, 'running'], [{ status: 'retrying', last_error: 'timeout', updated_at: T1 }, 'retrying', 'timeout'], [{ status: 'failed', attempts: 2, updated_at: T2, finished_at: T2 }, 'failed', 'timeout']] },
  transcode: { db: 'SEARCH_DB', table: 'media_jobs', key: { video_id: 'v1' }, id: 'transcode:v1', pipeline: 'media', first: [{ job_id: 'r1', status: 'queued', queued_at: T0, updated_at: T0 }, 'queued'], then: [[{ status: 'transcoding', attempts: 1, started_at: T1, updated_at: T1 }, 'running'], [{ status: 'ready', ready_at: T2, container_seconds: 60, updated_at: T2 }, 'succeeded']] },
  removal: { db: 'SEARCH_DB', table: 'media_bunny_removals', key: { video_id: 'v2' }, id: 'removal:v2', pipeline: 'media', first: [{ status: 'scheduled', scheduled_at: T0, delete_after: T2, updated_at: T0 }, 'waiting'], then: [[{ status: 'removing', attempts: 1, updated_at: T1 }, 'running'], [{ status: 'removed', removed_at: T2, updated_at: T2 }, 'succeeded']] },
  backfill: { db: 'SEARCH_DB', table: 'media_backfill_runs', key: { id: 'b1' }, id: 'backfill:b1', pipeline: 'media', first: [{ status: 'estimating', created_at: T0, updated_at: T0 }, 'running'], then: [[{ status: 'stopped_budget', updated_at: T1 }, 'waiting', 'budget'], [{ status: 'done', updated_at: T2 }, 'succeeded']] },
  caption: { db: 'SEARCH_DB', table: 'caption_jobs', key: { id: 'c1' }, id: 'caption:c1', pipeline: 'captions', first: [{ video_id: 'v1', kind: 'transcribe', status: 'queued', created_at: T0, updated_at: T0 }, 'queued'], then: [[{ status: 'waiting_budget', updated_at: T1 }, 'waiting', 'budget'], [{ status: 'transcribing', started_at: T1, updated_at: T1 }, 'running'], [{ status: 'ready', cost_usd: 0.25, finished_at: T2, updated_at: T2 }, 'succeeded']] },
  short_run: { db: 'SEARCH_DB', table: 'short_suggestion_runs', key: { id: 's1' }, id: 'short_run:s1', pipeline: 'shorts', first: [{ video_id: 'v1', channel_id: 'ch1', status: 'waiting_captions', created_at: T0, updated_at: T0 }, 'waiting'], then: [[{ status: 'analyzing', attempt: 1, updated_at: T1 }, 'running'], [{ status: 'failed', error: 'cancelled', updated_at: T2 }, 'cancelled']] },
  short_extract: { db: 'SEARCH_DB', table: 'short_extractions', key: { id: 'x1' }, id: 'short_extract:x1', pipeline: 'shorts', first: [{ source_video_id: 'v1', channel_id: 'ch1', status: 'queued', created_at: T0, updated_at: T0 }, 'queued'], then: [[{ status: 'rendering', run_id: 'r1', updated_at: T1 }, 'running'], [{ status: 'failed', error: 'x', updated_at: T2 }, 'failed']] },
  youtube: { db: 'SEARCH_DB', table: 'yt_imports', key: { id: 'y1' }, id: 'youtube:y1', pipeline: 'imports', first: [{ channel_id: 'ch1', status: 'listing', created_at: T0, updated_at: T0 }, 'running'], then: [[{ status: 'ready', updated_at: T1 }, 'waiting', 'needs_a_choice'], [{ status: 'finished', updated_at: T2 }, 'succeeded']] },
  pull: { db: 'SEARCH_DB', table: 'video_pull_jobs', key: { video_id: 'v3' }, id: 'pull:v3', pipeline: 'imports', first: [{ channel_id: 'ch1', source_url: 'https://files.example/secret?token=abc', source_host: 'files.example', status: 'queued', created_at: T0, updated_at: T0 }, 'queued'], then: [[{ status: 'pulling', attempts: 1, updated_at: T1 }, 'running'], [{ status: 'failed', error_code: 'too_large', updated_at: T2 }, 'failed']] },
  social_post: { db: 'SEARCH_DB', table: 'social_deliveries', key: { id: 'd1' }, id: 'social_post:d1', pipeline: 'social', first: [{ channel_id: 'ch1', event: 'video.published', entity_id: 'v1', status: 'queued', created_at: T0, updated_at: T0 }, 'queued'], then: [[{ status: 'sending', attempts: 1, updated_at: T1 }, 'running'], [{ status: 'sent', sent_at: T2, cost_micros: 5000, updated_at: T2 }, 'succeeded']] },
  social_webhook: { db: 'SEARCH_DB', table: 'social_webhook_deliveries', key: { id: 'w1' }, id: 'social_webhook:w1', pipeline: 'social', first: [{ channel_id: 'ch1', event: 'post.published', entity_id: 'p1', status: 'queued', created_at: T0, updated_at: T0 }, 'queued'], then: [[{ status: 'failed', attempts: 3, updated_at: T2 }, 'failed']] },
  account_event: { db: 'SEARCH_DB', table: 'account_events_received', key: { jti: 'a1' }, id: 'account_event:a1', pipeline: 'events', first: [{ type: 'account-purged', user_id: 'u1', status: 'received', received_at: T0 }, 'queued'], then: [[{ status: 'applied', settled_at: T1 }, 'succeeded']] },
  index_repair: { db: 'SEARCH_DB', table: 'index_repairs', key: { entity: 'video', id: 'v9' }, id: 'index_repair:video:v9', pipeline: 'events', first: [{ status: 'pending', reason: 'write failed', created_at: T0, updated_at: T0 }, 'queued'], then: [[{ status: 'pending', attempts: 1, updated_at: T1 }, 'retrying'], [{ status: 'failed', attempts: 5, updated_at: T2 }, 'failed']] },
  category: { db: 'SEARCH_DB', table: 'category_suggestions', key: { subject_id: 'v1' }, id: 'category:v1', pipeline: 'review', first: [{ subject_type: 'video', status: 'pending', created_at: T0, updated_at: T0 }, 'queued'], then: [[{ status: 'budget', updated_at: T1 }, 'waiting', 'budget'], [{ status: 'done', updated_at: T2 }, 'succeeded']] },
  release_note: { db: 'REPORTS_DB', table: 'release_notes_jobs', key: { id: 'AlUmmahNow:v1' }, id: 'release_note:AlUmmahNow:v1', pipeline: 'notes', first: [{ repo: 'AlUmmahNow', tag: 'v1', revision: 'a', state: 'queued', updated_at: T0 }, 'queued'], then: [[{ state: 'running', attempt: 1, updated_at: T1 }, 'running'], [{ state: 'succeeded', updated_at: T2 }, 'succeeded']] },
  purge: { db: 'REPORTS_DB', table: 'retention_purge_runs', key: { id: 'p1' }, id: 'purge:p1', pipeline: 'admin', first: [{ status: 'running', created_at: T0, updated_at: T0, started_at: T0 }, 'running'], then: [[{ status: 'succeeded', finished_at: T2, updated_at: T2 }, 'succeeded']] },
  newsletter: { db: 'REPORTS_DB', table: 'newsletter_issues', key: { id: 'n1' }, id: 'newsletter:n1', pipeline: 'mail', first: [{ status: 'draft', created_at: T0, updated_at: T0 }, null], then: [[{ status: 'sending', send_started_at: T1, updated_at: T1 }, 'queued'], [{ fanned_out_at: T1 }, 'running'], [{ status: 'sent', sent_at: T2, updated_at: T2 }, 'succeeded']] },
  contact_notify: { db: 'REPORTS_DB', table: 'contact_messages', key: { id: 'm1' }, id: 'contact_notify:m1', pipeline: 'mail', first: [{ notify_status: 'queued', created_at: T0, updated_at: T0 }, 'queued'], then: [[{ notify_status: 'failed', updated_at: T2 }, 'failed', 'gave_up']] },
  contact_reply: { db: 'REPORTS_DB', table: 'contact_notes', key: { id: 'r1' }, id: 'contact_reply:r1', pipeline: 'mail', first: [{ message_id: 'm1', kind: 'reply', body: 'Private words', email_status: 'queued', created_at: T0 }, 'queued'], then: [[{ email_status: 'sent' }, 'succeeded']] },
  review: { db: 'REPORTS_DB', table: 'content_reviews', key: { id: 'cr1' }, id: 'review:cr1', pipeline: 'review', first: [{ subject_type: 'video', subject_id: 'v1', status: 'checking', created_at: T0, updated_at: T0 }, 'running'], then: [[{ status: 'held', hold_cause: 'policy', checked_at: T1, updated_at: T1 }, 'succeeded']] },
  auth_request: { db: 'REPORTS_DB', table: 'auth_moderation_requests', key: { id: 'ar1' }, id: 'auth_request:ar1', pipeline: 'review', first: [{ delivery_status: 'sending', created_at: T0, updated_at: T0 }, 'running'], then: [[{ delivery_status: 'failed', delivery_attempts: 5, updated_at: T2 }, 'failed']] },
  import_file: { db: 'REPORTS_DB', table: 'import_items', key: { id: 'if1' }, id: 'import_file:if1', pipeline: 'imports', first: [{ batch_id: 'ib1', channel_id: 'ch1', state: 'planned', created_at: T0, updated_at: T0 }, null], then: [[{ state: 'failed', video_id: 'v8', error: 'timeout', updated_at: T1 }, 'failed', 'timeout'], [{ state: 'uploaded', updated_at: T2 }, 'succeeded']] },
  cost: { db: 'COSTS_DB', table: 'cost_job_progress', key: { id: 'cloudflare:2026-12-13' }, id: 'cost:cloudflare:2026-12-13', pipeline: 'cost', first: [{ job: 'cloudflare', status: 'queued', queued_at: T0, updated_at: T0 }, 'queued'], then: [[{ status: 'running', attempts: 1, updated_at: T1 }, 'running'], [{ status: 'ok', finished_at: T2, updated_at: T2 }, 'succeeded']] },
  cost_mail: { db: 'COSTS_DB', table: 'cost_alert_deliveries', key: { fingerprint: 'f1', user_id: 'u1' }, id: 'cost_mail:f1|u1', pipeline: 'mail', first: [{ status: 'queued', created_at: T0, updated_at: T0 }, 'queued'], then: [[{ status: 'failed', updated_at: T2 }, 'failed', 'gave_up']] },
  probe: { db: 'STATUS_DB', table: 'component_state', key: { component: 'api' }, id: 'probe:api', pipeline: 'checks', first: [{ state: 'operational', raw: 'operational', checked_at: T0 }, 'succeeded'], then: [[{ raw: 'unknown', checked_at: T1 }, 'failed', 'no_reading'], [{ raw: 'major_outage', checked_at: T2 }, 'succeeded']] },
  incident: { db: 'STATUS_DB', table: 'notifications', key: { id: 'nt1' }, id: 'incident:nt1', pipeline: 'mail', first: [{ incident_id: 'i1', created_at: T0 }, 'queued'], then: [[{ fanned_out_at: T1 }, 'succeeded']] },
};

for (const [src, c] of Object.entries(CASES)) {
  test(`${src}: its row becomes a job and follows its states`, async () => {
    const h = await jobsHarness();
    const db = h.env[c.db];
    const { results } = await db.prepare('SELECT name FROM pragma_table_info(?)').bind(c.table).all<{ name: string }>();
    const has = new Set(results.map((r) => r.name));
    const only = (row: Record<string, unknown>) => Object.fromEntries(Object.entries(row).filter(([k]) => has.has(k) || !['created_at', 'updated_at', 'started_at', 'finished_at', 'sent_at'].includes(k)));
    await put(db, c.table, { ...c.key, ...only(c.first[0]) });
    await h.drain();
    const first = await h.head(c.id);
    if (c.first[1] === null) assert.equal(first, null);
    else assert.equal(first?.state, c.first[1], JSON.stringify(await h.heads()));
    for (const [set, state, reason] of c.then) {
      await change(db, c.table, c.key, only(set));
      await h.drain();
      const head = (await h.head(c.id))!;
      assert.ok(head, JSON.stringify(await h.heads()));
      assert.equal(head.state, state);
      assert.equal(head.pipeline, c.pipeline);
      if (reason !== undefined) assert.equal(head.reason, reason);
    }
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM job_outbox').first<{ n: number }>())!.n, 0);
    // Nothing a person typed, no address and no link reaches the projection
    const all = JSON.stringify([await h.heads(), (await h.env.REPORTS_DB.prepare('SELECT * FROM job_event').all()).results]);
    assert.doesNotMatch(all, /token=|files\.example|Private words/);
  });
}

test('an erased account: its finished jobs leave the dashboard when the source lets go of the name', async () => {
  const h = await jobsHarness();
  const row = { kind: 'user.sync-holds', target_kind: 'user', target_id: 'u-gone', created_at: T0, updated_at: T0 };
  await put(h.env.SEARCH_DB, 'admin_jobs', { id: 'j1', ...row, status: 'succeeded', finished_at: T1 });
  await put(h.env.SEARCH_DB, 'admin_jobs', { id: 'j2', ...row, target_id: 'u-stays', status: 'succeeded', finished_at: T1 });
  await h.drain();
  assert.equal((await h.heads()).length, 2);
  // What the erasure does to the source (processor erasure/admin-history.ts), before its last change was even read
  await change(h.env.SEARCH_DB, 'admin_jobs', { id: 'j1' }, { status: 'failed' });
  await change(h.env.SEARCH_DB, 'admin_jobs', { id: 'j1' }, { target_id: 'deleted-user' });
  await h.drain();
  assert.deepEqual((await h.heads()).map((j) => j.id), ['admin:j2']);
  const logs = JSON.stringify((await h.env.REPORTS_DB.prepare('SELECT * FROM job_event').all()).results);
  assert.doesNotMatch(logs, /admin:j1/);
});
