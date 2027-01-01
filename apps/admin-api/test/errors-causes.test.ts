/**
 * Needs action by cause (#2198): grouping, the badge counts, Retry all as a queued idempotent run,
 * items that close themselves, the sweep and quiet groups.
 */
import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { newErrorRef, scrubEvent, type ErrorEventInput } from '@al-ummah/shared-types';
import {
  autoResolveQuietGroups,
  backfillCauseKeys,
  causeKeyFor,
  errorCounts,
  getActionItem,
  getErrorGroup,
  ingestErrorEvents,
  listErrorGroups,
  listGroupCauses,
  listGroupItemsPage,
  listNeedsActionCauses,
  openActionCount,
  openCauseCount,
  pruneErrorData,
  releaseStuckRetries,
  retireCaptionReviewActions,
  setCauseStatus,
  setErrorStatus,
} from '../src/lib/errors-store';
import { runRetry } from '../src/lib/errors-actions';
import { CAUSE_RETRY_BATCH, causeRetryItemKey, consumeCauseRetry, queueCauseRetry, runCauseRetryStep, type CauseRetryMessage } from '../src/lib/errors-causes';
import { consumeErrorQueue } from '../src/endpoints/errors/ErrorsIngest';
import { sweepNeedsAction } from '../src/lib/errors-sweep';
import { scheduleInviteSyncs } from '../src/lib/invites';
import { listErrorQueue } from '../src/lib/queue/errors-queue';
import { sqliteD1 } from './d1-sqlite';

const NOW = new Date('2026-12-01T15:40:00.000Z');
const ctx = (now = NOW) => ({ now, environment: 'production', random: () => 0.99 });
const admin = { id: 'usr_admin', email: 'admin@example.com' };
/** An admin (not super admin): no child safety items, no super-admin-only Retry. */
const asAdmin = { actor: admin, roles: ['admin'], childSafety: false };
const asSuperAdmin = { actor: admin, roles: ['super_admin'], childSafety: true };
/** A Retry only super admins may use (import_sources:manage). */
const superAdminRetry = JSON.stringify({ kind: 'service', service: 'api-videos', path: '/internal/admin/import/sources/retry', body: { id: 's1' } });

/** An AdminJob dead letter as the processor reports it (a reason with the job's own ids in it). */
const deadLetter = (n: number, reason = `Job job_${n.toString(16).padStart(8, '0')} failed: D1_ERROR: no such column: next_run_at`) =>
  scrubEvent({
    app: 'processor',
    kind: 'action',
    ref: newErrorRef(),
    message: reason,
    occurredAt: NOW.toISOString(),
    action: {
      key: `dlq:q-${n}`,
      source: 'dlq',
      title: 'Queue message dead-lettered (AdminJob)',
      itemType: 'dead-letter',
      itemId: `m-${n}`,
      retry: { kind: 'service', service: 'processor', path: '/dlq/replay', body: { id: `q-${n}` } },
      retryLabel: 'Replay message',
    },
  })!;

const captionFailure = (jobId: string, reason: string, videoId = 'v1') =>
  scrubEvent({
    app: 'processor',
    kind: 'action',
    ref: newErrorRef(),
    message: reason,
    occurredAt: NOW.toISOString(),
    action: {
      key: `caption-job:${jobId}`,
      source: 'queue',
      title: 'Caption translation failed',
      itemType: 'video',
      itemId: videoId,
      retry: { kind: 'service', service: 'api-videos', path: '/internal/captions/jobs/retry', body: { jobId } },
      retryLabel: 'Try again',
    },
  })!;

async function groupOf(db: D1Database, key: string): Promise<string> {
  const row = await db.prepare('SELECT group_id FROM error_actions WHERE item_key = ?').bind(key).first<{ group_id: string }>();
  return row!.group_id;
}

describe('grouping by cause', () => {
  let db: D1Database;
  beforeEach(() => {
    db = sqliteD1();
  });

  it('150 dead letters failing the same way are one cause; a different reason is another', async () => {
    const events: ErrorEventInput[] = [];
    for (let i = 1; i <= 150; i++) events.push(deadLetter(i));
    events.push(deadLetter(151, 'Job job_ffff0001 failed: R2 put timed out after 30000 ms'));
    for (let i = 0; i < events.length; i += 20) await ingestErrorEvents(db, events.slice(i, i + 20), ctx());
    assert.deepEqual(await openCauseCount(db), { causes: 2, items: 151 });
    const list = await listNeedsActionCauses(db, { limit: 25, offset: 0 });
    assert.equal(list.total, 2);
    assert.equal(list.items, 151);
    const big = list.causes.find((c) => c.items === 150)!;
    assert.ok(big, 'the 150 are one row');
    assert.equal(big.title, 'Queue message dead-lettered (AdminJob)');
    assert.equal(big.retryable, 150);
    assert.equal(big.preview.length, 5, 'the newest five are listed under it');
    assert.ok(big.preview.every((p) => p.cause_key === big.cause_key));
    assert.equal(big.first_seen, NOW.toISOString());
    assert.equal(big.last_seen, NOW.toISOString());
    const groupId = await groupOf(db, 'dlq:q-1');
    assert.equal(big.cause_key, causeKeyFor(groupId, 'Job job_00000001 failed: D1_ERROR: no such column: next_run_at'));
    // Paged through on the group page
    const page = await listGroupItemsPage(db, groupId, { cause: big.cause_key, limit: 25, offset: 125 });
    assert.equal(page.total, 150);
    assert.equal(page.items.length, 25);
    assert.equal((await listGroupCauses(db, groupId)).length, 2);
  });

  it('the cause ignores ids, numbers and URLs but not the reason itself', () => {
    const a = causeKeyFor('eg_0000000000000001', 'Workers AI 3021: rate limited (job 4f2a9c1b-2c3d-4e5f-8a9b-0c1d2e3f4a5b)');
    const b = causeKeyFor('eg_0000000000000001', 'Workers AI 3021: rate limited (job 9e8d7c6b-5a4f-4e3d-9c2b-1a0f9e8d7c6b)');
    const c = causeKeyFor('eg_0000000000000001', 'segment_alternatives_invalid');
    const d = causeKeyFor('eg_0000000000000002', 'segment_alternatives_invalid');
    assert.equal(a, b);
    assert.notEqual(a, c);
    assert.notEqual(c, d, 'another group is another cause');
    assert.match(a, /^ec_[0-9a-f]{16}$/);
  });

  it('badges: causes, not items; new groups count only while they have events', async () => {
    for (let i = 1; i <= 40; i++) await ingestErrorEvents(db, [deadLetter(i)], ctx());
    const old = new Date(NOW.getTime() - 10 * 86400_000);
    const quiet = scrubEvent({ app: 'web', kind: 'unhandled', ref: newErrorRef(), message: 'Old failure', release: 'r1', occurredAt: old.toISOString() })!;
    await ingestErrorEvents(db, [quiet], ctx(old));
    const fresh = scrubEvent({ app: 'web', kind: 'unhandled', ref: newErrorRef(), message: 'Fresh failure', release: 'r2', occurredAt: NOW.toISOString() })!;
    await ingestErrorEvents(db, [fresh], ctx());
    const counts = await errorCounts(db, true, NOW);
    assert.equal(counts.new, 3, 'all new groups');
    assert.equal(counts.newRecent, 2, 'the quiet one is not in the All errors badge');
    assert.equal(counts.quiet, 1);
    assert.equal(counts.newRecentWithoutItems, 1, 'the dead letter group is counted as its cause instead');
    assert.deepEqual(await openCauseCount(db), { causes: 1, items: 40 });
  });

  it('rows from before the migration get their cause from the backfill', async () => {
    await ingestErrorEvents(db, [deadLetter(1), deadLetter(2)], ctx());
    await db.prepare('UPDATE error_actions SET cause_key = NULL').run();
    assert.deepEqual(await openCauseCount(db), { causes: 1, items: 2 }, 'without a cause they count once per group');
    assert.equal(await backfillCauseKeys(db), 2);
    assert.equal(await backfillCauseKeys(db), 0, 'idempotent');
    const rows = (await db.prepare('SELECT DISTINCT cause_key FROM error_actions').all<{ cause_key: string }>()).results;
    assert.equal(rows.length, 1);
    assert.match(rows[0].cause_key, /^ec_/);
  });
});

describe('closing items with their group or cause', () => {
  let db: D1Database;
  beforeEach(() => {
    db = sqliteD1();
  });

  it('resolving a group closes its items; one that fails again reopens it', async () => {
    await ingestErrorEvents(db, [deadLetter(1), deadLetter(2)], ctx());
    const groupId = await groupOf(db, 'dlq:q-1');
    await setErrorStatus(db, groupId, 'resolved', admin, NOW);
    assert.deepEqual(await openCauseCount(db), { causes: 0, items: 0 });
    const statuses = (await db.prepare('SELECT status FROM error_actions').all<{ status: string }>()).results.map((r) => r.status);
    assert.deepEqual(statuses, ['resolved', 'resolved']);
    await ingestErrorEvents(db, [deadLetter(1)], ctx(new Date(NOW.getTime() + 60_000)));
    assert.deepEqual(await openCauseCount(db), { causes: 1, items: 1 });
    assert.equal((await getErrorGroup(db, groupId))!.status, 'new');
  });

  it('ignoring a group dismisses its items', async () => {
    await ingestErrorEvents(db, [deadLetter(1)], ctx());
    const groupId = await groupOf(db, 'dlq:q-1');
    await setErrorStatus(db, groupId, 'ignored', admin, NOW);
    const row = await db.prepare('SELECT status FROM error_actions').first<{ status: string }>();
    assert.equal(row!.status, 'dismissed');
  });

  it('Dismiss all closes one cause and leaves the other', async () => {
    await ingestErrorEvents(db, [deadLetter(1), deadLetter(2), deadLetter(3, 'Job job_00000003 failed: quota exceeded')], ctx());
    const groupId = await groupOf(db, 'dlq:q-1');
    const cause = causeKeyFor(groupId, 'x');
    assert.equal(await setCauseStatus(db, groupId, cause, 'dismissed', admin, NOW), 0, 'an unknown cause closes nothing');
    const rateLimited = (await listGroupCauses(db, groupId)).find((c) => c.items === 2)!;
    assert.equal(await setCauseStatus(db, groupId, rateLimited.cause_key, 'dismissed', admin, NOW), 2);
    assert.deepEqual(await openCauseCount(db), { causes: 1, items: 1 });
  });
});

describe('Retry all', () => {
  let db: D1Database;
  let sent: unknown[];
  let replays: string[];
  const env = (over: Record<string, unknown> = {}) =>
    ({
      REPORTS_DB: db,
      ENVIRONMENT: 'production',
      INTERNAL_API_KEY: 'k',
      ERRORS_QUEUE: { send: async (m: unknown) => void sent.push(m) },
      PROCESSOR: {
        fetch: async (_url: string, init?: RequestInit) => {
          const id = (JSON.parse(String(init?.body)) as { id: string }).id;
          replays.push(id);
          return new Response(JSON.stringify({ status: 'replayed' }), { status: id === 'q-3' ? 409 : 200 });
        },
      },
      ...over,
    }) as never;
  beforeEach(async () => {
    db = sqliteD1();
    sent = [];
    replays = [];
  });

  it('queues one run for the cause; the consumer retries in batches until done, idempotently', async () => {
    const events: ErrorEventInput[] = [];
    for (let i = 1; i <= 45; i++) events.push(deadLetter(i));
    for (let i = 0; i < events.length; i += 20) await ingestErrorEvents(db, events.slice(i, i + 20), ctx());
    const groupId = await groupOf(db, 'dlq:q-1');
    const [cause] = await listGroupCauses(db, groupId);
    const out = await queueCauseRetry(env(), groupId, cause.cause_key, asAdmin, NOW);
    assert.deepEqual(out, { queued: 45, skipped: 0 });
    assert.equal(sent.length, 1, 'one message for the whole cause');
    const msg = sent[0] as CauseRetryMessage;
    assert.equal(msg.kind, 'cause-retry');
    assert.equal((await listGroupCauses(db, groupId))[0].retrying, 45);

    const acks: string[] = [];
    const deliver = async (body: unknown) =>
      consumeErrorQueue({ queue: 'al-ummah-now-errors', messages: [{ body, attempts: 1, ack: () => acks.push('ack'), retry: () => acks.push('retry') }] }, env());
    await deliver(msg);
    assert.equal(replays.length, CAUSE_RETRY_BATCH);
    assert.equal(sent.length, 2, 'the next step is queued');
    // A redelivery of the first step skips what it already attempted
    await deliver(msg);
    await deliver(msg);
    assert.equal(replays.length, 45, 'every item retried exactly once');
    assert.equal(new Set(replays).size, 45);
    assert.deepEqual(acks, ['ack', 'ack', 'ack']);
    const left = await listGroupCauses(db, groupId);
    assert.equal(left.length, 1);
    assert.equal(left[0].items, 1, 'the one whose replay failed stays open, with its reason');
    assert.equal(left[0].retrying, 0);
    assert.match(left[0].last_attempt_result ?? '', /409/);
  });

  it('only queues the items whose Retry the admin may use', async () => {
    await ingestErrorEvents(db, [deadLetter(1), deadLetter(2)], ctx());
    const groupId = await groupOf(db, 'dlq:q-1');
    const [cause] = await listGroupCauses(db, groupId);
    await db.prepare('UPDATE error_actions SET retry_json = ?').bind(superAdminRetry).run();
    assert.deepEqual(await queueCauseRetry(env(), groupId, cause.cause_key, asAdmin, NOW), { queued: 0, skipped: 2 });
    assert.equal(sent.length, 0);
  });

  it('a step that fails is retried with backoff; one that fails in the DLQ reopens the items and flags the admin', async () => {
    await ingestErrorEvents(db, [deadLetter(1), deadLetter(2)], ctx());
    const groupId = await groupOf(db, 'dlq:q-1');
    const [cause] = await listGroupCauses(db, groupId);
    await queueCauseRetry(env(), groupId, cause.cause_key, asAdmin, NOW);
    const msg = sent[0] as CauseRetryMessage;
    const failing = { ...env(), REPORTS_DB: new Proxy(db, { get: (t, p) => (p === 'prepare' ? (sql: string) => (/FROM error_actions WHERE retry_run = \? AND status = 'retrying'/.test(sql) ? (() => { throw new Error('D1 overloaded'); })() : t.prepare(sql)) : (t as never)[p]) }) } as never;
    const retries: number[] = [];
    await consumeErrorQueue({ queue: 'al-ummah-now-errors', messages: [{ body: msg, attempts: 2, ack: () => undefined, retry: (o?: { delaySeconds?: number }) => retries.push(o?.delaySeconds ?? -1) }] }, failing);
    assert.deepEqual(retries, [20]);
    assert.equal(await consumeCauseRetry(failing, msg, true), 'done');
    const items = (await db.prepare("SELECT status, last_attempt_result FROM error_actions WHERE item_key GLOB 'dlq:*'").all<{ status: string; last_attempt_result: string }>()).results;
    assert.ok(items.every((i) => i.status === 'open' && /did not finish: D1 overloaded/.test(i.last_attempt_result)));
    const flag = await db.prepare('SELECT title, retry_json FROM error_actions WHERE item_key = ?').bind(causeRetryItemKey(groupId, cause.cause_key)).first<{ title: string; retry_json: string }>();
    assert.equal(flag!.title, 'Retry all did not finish');
    assert.deepEqual(JSON.parse(flag!.retry_json), { kind: 'builtin', handler: 'errors-retry-cause', args: { groupId, cause: cause.cause_key } });
  });

  it('a run retries only the items it was started with, and checks each one again as the admin', async () => {
    await ingestErrorEvents(db, [1, 2, 3, 4].map((n) => deadLetter(n)), ctx());
    const groupId = await groupOf(db, 'dlq:q-1');
    const [cause] = await listGroupCauses(db, groupId);
    assert.deepEqual(await queueCauseRetry(env(), groupId, cause.cause_key, asAdmin, NOW), { queued: 4, skipped: 0 });
    const msg = sent[0] as CauseRetryMessage;
    assert.match(msg.runId, /^rr_[0-9a-f]{16}$/);
    assert.deepEqual([msg.roles, msg.childSafety], [['admin'], false]);
    // After the run started: an item joins the cause (and sits in retrying for another reason), one
    // queued item's Retry now needs a permission the admin lacks, another becomes a child safety item
    const later = new Date(NOW.getTime() + 1000);
    await ingestErrorEvents(db, [deadLetter(5)], ctx(later));
    await db.prepare("UPDATE error_actions SET status = 'retrying' WHERE item_key = 'dlq:q-5'").run();
    await db.prepare("UPDATE error_actions SET retry_json = ? WHERE item_key = 'dlq:q-2'").bind(superAdminRetry).run();
    await db.prepare("UPDATE error_actions SET item_key = 'child-safety-case:q-3' WHERE item_key = 'dlq:q-3'").run();
    await runCauseRetryStep(env(), msg, () => later);
    assert.deepEqual([...replays].sort(), ['q-1', 'q-4'], 'only the run\'s own items the admin may still retry');
    const rows = (await db.prepare('SELECT item_key, status, last_attempt_result FROM error_actions ORDER BY item_key').all<{ item_key: string; status: string; last_attempt_result: string | null }>()).results;
    const by = new Map(rows.map((r) => [r.item_key, r]));
    assert.equal(by.get('dlq:q-2')!.status, 'open');
    assert.match(by.get('dlq:q-2')!.last_attempt_result!, /Skipped by Retry all: .*permission/);
    assert.equal(by.get('child-safety-case:q-3')!.status, 'open');
    assert.match(by.get('child-safety-case:q-3')!.last_attempt_result!, /Skipped by Retry all: child safety/);
    assert.equal(by.get('dlq:q-5')!.status, 'retrying', 'an item the run was not started with is left alone');
    const activity = (await db.prepare('SELECT body FROM error_group_activity WHERE group_id = ?').bind(groupId).all<{ body: string }>()).results;
    assert.ok(activity.some((a) => /dlq:q-2.*Skipped by Retry all/.test(a.body)), 'a skipped item is recorded');
    assert.deepEqual(await runCauseRetryStep(env(), msg, () => later), { attempted: 0, more: false });
  });

  it('the Retry of a run that gave up only acts on a group the admin may see, as that admin', async () => {
    // A child safety group: super admins only
    const safety = (n: number) => ({ ...deadLetter(n), action: { ...deadLetter(n).action!, key: `child-safety-case:q-${n}`, title: 'Child safety case step failed' } });
    await ingestErrorEvents(db, [safety(1), safety(2)], ctx());
    const groupId = await groupOf(db, 'child-safety-case:q-1');
    const [cause] = await listGroupCauses(db, groupId);
    const spec = { kind: 'builtin' as const, handler: 'errors-retry-cause', args: { groupId, cause: cause.cause_key ?? '' } };
    const noCaller = await runRetry(env(), spec, 'a');
    assert.equal(noCaller.status, 'open');
    const refused = await runRetry(env(), spec, 'a', asAdmin);
    assert.deepEqual([refused.ok, refused.status, refused.result], [false, 'open', 'Error group not found']);
    assert.equal(sent.length, 0, 'nothing queued for an admin who cannot see the group');
    const done = await runRetry(env(), spec, 'a', asSuperAdmin);
    assert.equal(done.ok, true);
    assert.equal(sent.length, 1);
    assert.deepEqual([(sent[0] as CauseRetryMessage).childSafety, (sent[0] as CauseRetryMessage).actor], [true, admin]);
    // A group that no longer exists: the flag is dismissed
    const gone = await runRetry(env(), { ...spec, args: { groupId: 'eg_00000000000000ff', cause: '' } }, 'a', asSuperAdmin);
    assert.equal(gone.status, 'dismissed');
  });

  it('a run on a child safety group that gives up flags only super admins', async () => {
    const safety = (n: number) => ({ ...deadLetter(n), action: { ...deadLetter(n).action!, key: `child-safety-case:q-${n}`, title: 'Child safety case step failed' } });
    await ingestErrorEvents(db, [safety(1)], ctx());
    const groupId = await groupOf(db, 'child-safety-case:q-1');
    const [cause] = await listGroupCauses(db, groupId);
    await queueCauseRetry(env(), groupId, cause.cause_key, asSuperAdmin, NOW);
    const msg = sent[0] as CauseRetryMessage;
    const failing = { ...env(), REPORTS_DB: new Proxy(db, { get: (t, p) => (p === 'prepare' ? (sql: string) => (/FROM error_actions WHERE retry_run = \? AND status = 'retrying'/.test(sql) ? (() => { throw new Error('D1 overloaded'); })() : t.prepare(sql)) : (t as never)[p]) }) } as never;
    assert.equal(await consumeCauseRetry(failing, msg, true), 'done');
    const key = causeRetryItemKey(groupId, cause.cause_key, true);
    assert.match(key, /^child-safety-errors-retry-all:/);
    const flag = await db.prepare('SELECT id, group_id FROM error_actions WHERE item_key = ?').bind(key).first<{ id: string; group_id: string }>();
    assert.ok(flag, 'flagged with a child safety key');
    assert.equal(await getActionItem(db, flag!.id, false), null, 'hidden from admins');
    assert.equal(await getErrorGroup(db, flag!.group_id, false), null, 'its group too');
    assert.ok(await getActionItem(db, flag!.id, true), 'shown to super admins');
  });

  it('without a queue the run is done inline', async () => {
    await ingestErrorEvents(db, [deadLetter(1), deadLetter(2)], ctx());
    const groupId = await groupOf(db, 'dlq:q-1');
    const [cause] = await listGroupCauses(db, groupId);
    await queueCauseRetry(env({ ERRORS_QUEUE: undefined }), groupId, cause.cause_key, asAdmin, NOW);
    assert.equal(replays.length, 2);
    assert.deepEqual(await openCauseCount(db), { causes: 0, items: 0 });
  });

  it('runCauseRetryStep reports whether more items are left', async () => {
    assert.deepEqual(await runCauseRetryStep(env(), { v: 1, kind: 'cause-retry', groupId: 'eg_0000000000000000', cause: null, runId: 'rr_0000000000000000', startedAt: NOW.toISOString(), actor: admin, roles: ['admin'], childSafety: false }), { attempted: 0, more: false });
  });

  it('a Retry all left in retrying for hours goes back to open', async () => {
    await ingestErrorEvents(db, [deadLetter(1)], ctx());
    await db.prepare("UPDATE error_actions SET status = 'retrying', updated_at = ?").bind(new Date(NOW.getTime() - 7 * 3600_000).toISOString()).run();
    assert.equal(await releaseStuckRetries(db, NOW), 1);
    assert.equal((await db.prepare('SELECT status FROM error_actions').first<{ status: string }>())!.status, 'open');
  });
});

describe('needs-action sweep', () => {
  let db: D1Database;
  let search: D1Database;
  beforeEach(async () => {
    db = sqliteD1();
    search = sqliteD1([]);
    for (const sql of [
      'CREATE TABLE caption_jobs (id TEXT PRIMARY KEY, video_id TEXT NOT NULL, language TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, kids_media TEXT)',
      'CREATE TABLE admin_jobs (id TEXT PRIMARY KEY, kind TEXT NOT NULL, status TEXT NOT NULL)',
      'CREATE TABLE media_jobs (video_id TEXT PRIMARY KEY, status TEXT NOT NULL, ready_at TEXT)',
    ]) await search.prepare(sql).run();
  });
  const job = (id: string, video: string, language: string, status: string, minutes: number, kidsMedia: string | null = null) =>
    search.prepare('INSERT INTO caption_jobs VALUES (?, ?, ?, ?, ?, ?)').bind(id, video, language, status, new Date(NOW.getTime() + minutes * 60_000).toISOString(), kidsMedia).run();
  const statusOf = async (key: string) => (await db.prepare('SELECT status, last_attempt_result FROM error_actions WHERE item_key = ?').bind(key).first<{ status: string; last_attempt_result: string | null }>())!;

  it('a transcript for the kids check and a creator’s captions never close each other’s items; a newer transcript does, in any language', async () => {
    await ingestErrorEvents(db, [captionFailure('K', 'rate limited', 'v1'), captionFailure('P', 'rate limited', 'v2'), captionFailure('K1', 'rate limited', 'v3')], ctx());
    await job('K', 'v1', 'ar', 'failed', -10, '');
    await job('P2', 'v1', 'ar', 'ready', 5);
    await job('P', 'v2', 'ar', 'failed', -10);
    await job('K2', 'v2', 'ar', 'ready', 5, '');
    await job('K1', 'v3', 'ar', 'failed', -10, '');
    await job('K3', 'v3', 'en', 'ready', 5, '');
    assert.equal((await sweepNeedsAction({ REPORTS_DB: db, SEARCH_DB: search }, NOW)).captions, 1);
    assert.deepEqual([(await statusOf('caption-job:K')).status, (await statusOf('caption-job:P')).status, (await statusOf('caption-job:K1')).status], ['open', 'open', 'resolved']);
  });

  it('closes caption items whose job is ready, cancelled or superseded; a still-failing one stays open', async () => {
    await ingestErrorEvents(db, [captionFailure('A', 'rate limited', 'v1'), captionFailure('B', 'rate limited', 'v2'), captionFailure('C', 'rate limited', 'v3'), captionFailure('D', 'rate limited', 'v4')], ctx());
    await job('A', 'v1', 'ar', 'failed', -10);
    await job('A2', 'v1', 'ar', 'ready', 5); // a newer job for the same video and language finished
    await job('B', 'v2', 'ar', 'ready', -10); // finished, but its resolve was lost
    await job('C', 'v3', 'ar', 'cancelled', -10);
    await job('D', 'v4', 'ar', 'failed', -10);
    await job('D2', 'v4', 'en', 'ready', 5); // another language does not supersede it
    const out = await sweepNeedsAction({ REPORTS_DB: db, SEARCH_DB: search }, NOW);
    assert.equal(out.captions, 3);
    assert.equal((await statusOf('caption-job:A')).status, 'resolved');
    assert.match((await statusOf('caption-job:A')).last_attempt_result!, /Superseded.*A2/);
    assert.equal((await statusOf('caption-job:B')).status, 'resolved');
    assert.equal((await statusOf('caption-job:C')).status, 'dismissed');
    assert.equal((await statusOf('caption-job:D')).status, 'open');
    const groupId = await groupOf(db, 'caption-job:A');
    const activity = (await db.prepare("SELECT body FROM error_group_activity WHERE group_id = ? AND kind = 'item'").bind(groupId).all<{ body: string }>()).results;
    assert.ok(activity.some((a) => /3 items closed/.test(a.body)));
  });

  it('closes admin job dead letters once the job succeeded; older items are named by the processor', async () => {
    const named = scrubEvent({ ...deadLetter(1), action: { ...deadLetter(1).action!, itemType: 'admin-job', itemId: 'job-1' } })!;
    await ingestErrorEvents(db, [named, deadLetter(2), deadLetter(3), deadLetter(4), deadLetter(5)], ctx());
    for (const [id, status] of [['job-1', 'succeeded'], ['job-2', 'cancelled'], ['job-3', 'failed']]) {
      await search.prepare('INSERT INTO admin_jobs VALUES (?, ?, ?)').bind(id, 'media.backfill', status).run();
    }
    const asked: string[][] = [];
    const PROCESSOR = {
      fetch: async (url: string, init?: RequestInit) => {
        assert.equal(url, 'https://processor.internal/dlq/describe');
        assert.equal(new Headers(init?.headers).get('X-API-Key'), 'k');
        const ids = (JSON.parse(String(init?.body)) as { ids: string[] }).ids;
        asked.push(ids);
        const facts: Record<string, unknown> = {
          'q-2': { id: 'q-2', source: 'admin-jobs', jobId: 'job-2', replayed: false },
          'q-3': { id: 'q-3', source: 'admin-jobs', jobId: 'job-3', replayed: false },
          'q-4': { id: 'q-4', source: 'videos', jobId: null, replayed: true },
          // q-5 expired from the processor: left open
        };
        return new Response(JSON.stringify({ deadLetters: ids.map((i) => facts[i]).filter(Boolean) }));
      },
    };
    const out = await sweepNeedsAction({ REPORTS_DB: db, SEARCH_DB: search, PROCESSOR, INTERNAL_API_KEY: 'k' }, NOW);
    assert.equal(out.deadLetters, 3);
    assert.deepEqual(asked.flat().sort(), ['q-2', 'q-3', 'q-4', 'q-5'], 'only items without a job id are looked up');
    assert.equal((await statusOf('dlq:q-1')).status, 'resolved');
    assert.equal((await statusOf('dlq:q-2')).status, 'dismissed');
    assert.equal((await statusOf('dlq:q-3')).status, 'open', 'the job is still failed');
    assert.equal((await statusOf('dlq:q-4')).status, 'resolved');
    assert.equal((await statusOf('dlq:q-5')).status, 'open');
  });

  it('closes the dead letter of a review check once the review has a result or a decision', async () => {
    await ingestErrorEvents(db, [1, 2, 3, 4, 5].map((n) => deadLetter(n, 'The check did not end')), ctx());
    const at = NOW.toISOString();
    const rows: Array<[string, string, string | null, string | null, string | null]> = [
      ['r1', 'approved', at, null, null], // checked again, and it finished
      ['r2', 'checking', null, null, null],
      ['r3', 'in_review', at, 'check_failed', null],
      ['r4', 'rejected', null, 'check_failed', at],
      ['r5', 'in_review', at, 'nsfw', null],
    ];
    for (const [id, status, checked, cause, decided] of rows) {
      await db
        .prepare("INSERT INTO content_reviews (id, subject_type, subject_id, status, mode, timing, checked_at, hold_cause, decided_at, created_at, updated_at) VALUES (?, 'video', 'v1', ?, 'enforce', 'pre', ?, ?, ?, ?, ?)")
        .bind(id, status, checked, cause, decided, at, at)
        .run();
    }
    const PROCESSOR = {
      fetch: async (_url: string, init?: RequestInit) => {
        const { ids } = JSON.parse(String(init?.body)) as { ids: string[] };
        return Response.json({ deadLetters: ids.map((id) => ({ id, source: 'videos', jobId: null, reviewId: id.replace('q-', 'r'), replayed: false })) });
      },
    };
    assert.equal((await sweepNeedsAction({ REPORTS_DB: db, PROCESSOR, INTERNAL_API_KEY: 'k' }, NOW)).deadLetters, 3);
    const statuses = [];
    for (const n of [1, 2, 3, 4, 5]) statuses.push((await statusOf(`dlq:q-${n}`)).status);
    assert.deepEqual(statuses, ['resolved', 'open', 'open', 'resolved', 'resolved']);
  });

  it('closes the dead letter of a category suggestion once it was made, or nobody waits for it', async () => {
    await ingestErrorEvents(db, [1, 2, 3, 4, 5].map((n) => deadLetter(n, '3048: Unknown internal error')), ctx());
    await search.prepare('CREATE TABLE category_suggestions (subject_id TEXT PRIMARY KEY, status TEXT NOT NULL)').run();
    for (const [id, status] of [['v1', 'done'], ['v2', 'pending'], ['v3', 'failed']]) await search.prepare('INSERT INTO category_suggestions VALUES (?, ?)').bind(id, status).run();
    const subjects = ['v1', 'v2', 'v3', 'v-gone', 'draft:u1:k1'];
    const PROCESSOR = {
      fetch: async (_url: string, init?: RequestInit) => {
        const { ids } = JSON.parse(String(init?.body)) as { ids: string[] };
        return Response.json({ deadLetters: ids.map((id) => ({ id, source: 'videos', jobId: null, categorySubject: subjects[Number(id.slice(2)) - 1], replayed: false })) });
      },
    };
    assert.equal((await sweepNeedsAction({ REPORTS_DB: db, SEARCH_DB: search, PROCESSOR, INTERNAL_API_KEY: 'k' }, NOW)).deadLetters, 3);
    const statuses = [];
    for (const n of [1, 2, 3, 4, 5]) statuses.push((await statusOf(`dlq:q-${n}`)).status);
    assert.deepEqual(statuses, ['resolved', 'open', 'open', 'resolved', 'dismissed']);
  });

  it('keeps an image result open while the post or picture still waits for it, though the check is over', async () => {
    const at = NOW.toISOString();
    const item = (id: string) => ({ ...deadLetter(1), action: { ...deadLetter(1).action, key: `review-image-result:${id}`, title: 'Image check result not applied' } });
    const add = (id: string, over: { decided?: string; settled?: string; subject?: string } = {}) =>
      db
        .prepare("INSERT INTO content_reviews (id, subject_type, subject_id, status, mode, timing, checked_at, decided_at, result_settled_at, created_at, updated_at) VALUES (?, 'post', ?, 'approved', 'enforce', 'pre', ?, ?, ?, ?, ?)")
        .bind(id, over.subject ?? 'ch1/p1', at, over.decided ?? null, over.settled ?? null, at, at)
        .run();
    await add('waits');
    await add('settled', { settled: at });
    await add('decided', { decided: at });
    await add('case', { subject: 'ch1/p9' });
    await db.prepare("INSERT INTO csam_cases (id, matched_url, url_key, source, status, item_type, item_id, detected_at, created_by, created_at, updated_at) VALUES ('c', 'u', 'u', 'paste', 'containing', 'post', 'p9', '', '', '', '')").run();
    await ingestErrorEvents(db, [...['waits', 'settled', 'decided', 'case', 'gone'].map(item), deadLetter(1), deadLetter(2)] as never, ctx());
    const PROCESSOR = {
      fetch: async (_url: string, init?: RequestInit) => Response.json({ deadLetters: (JSON.parse(String(init?.body)) as { ids: string[] }).ids.map((id) => ({ id, source: 'videos', jobId: null, reviewId: id === 'q-1' ? 'waits' : 'settled', replayed: false })) }),
    };
    const out = await sweepNeedsAction({ REPORTS_DB: db, PROCESSOR, INTERNAL_API_KEY: 'k' }, NOW);
    assert.deepEqual([out.imageResults, out.deadLetters], [4, 1]);
    for (const [key, status] of [['review-image-result:waits', 'open'], ['review-image-result:settled', 'resolved'], ['review-image-result:decided', 'resolved'], ['review-image-result:case', 'resolved'], ['review-image-result:gone', 'resolved'], ['dlq:q-1', 'open'], ['dlq:q-2', 'resolved']] as const) {
      assert.equal((await statusOf(key)).status, status, key);
    }
  });

  it('closes the dead letters of a failed admin job once the job has its own item', async () => {
    const letter = (n: number) => scrubEvent({ ...deadLetter(n), action: { ...deadLetter(n).action!, itemType: 'admin-job', itemId: 'job-1' } })!;
    await ingestErrorEvents(db, [letter(1), letter(2)], ctx());
    await search.prepare('INSERT INTO admin_jobs VALUES (?, ?, ?)').bind('job-1', 'duplicates.scan', 'failed').run();
    assert.equal((await sweepNeedsAction({ REPORTS_DB: db, SEARCH_DB: search }, NOW)).deadLetters, 0, 'nothing else reports the failure yet');
    const failed = scrubEvent({ app: 'api-videos', kind: 'action', ref: newErrorRef(), message: 'Stopped', occurredAt: NOW.toISOString(), action: { key: 'admin-job:job-1', source: 'admin-job', title: 'Admin job failed: duplicates.scan', itemType: 'admin-job', itemId: 'job-1' } })!;
    await ingestErrorEvents(db, [failed], ctx());
    assert.equal((await sweepNeedsAction({ REPORTS_DB: db, SEARCH_DB: search }, NOW)).deadLetters, 2);
    assert.equal((await statusOf('dlq:q-1')).status, 'resolved');
    assert.equal((await statusOf('admin-job:job-1')).status, 'open');
  });

  it('closes a transcode item once the video transcoded after the failure', async () => {
    const transcode = (videoId: string) =>
      scrubEvent({ app: 'api-videos', kind: 'action', ref: newErrorRef(), message: 'no_video_stream', occurredAt: NOW.toISOString(), action: { key: `media-transcode:${videoId}`, source: 'processing', title: 'Video processing failed (R2 is its only copy)', itemType: 'video', itemId: videoId } })!;
    await ingestErrorEvents(db, [transcode('v1'), transcode('v2')], ctx());
    await search.prepare('INSERT INTO media_jobs VALUES (?, ?, ?)').bind('v1', 'ready', new Date(NOW.getTime() + 3600_000).toISOString()).run();
    await search.prepare('INSERT INTO media_jobs VALUES (?, ?, ?)').bind('v2', 'ready', new Date(NOW.getTime() - 3600_000).toISOString()).run();
    const out = await sweepNeedsAction({ REPORTS_DB: db, SEARCH_DB: search }, new Date(NOW.getTime() + 2 * 3600_000));
    assert.equal(out.transcodes, 1);
    assert.equal((await statusOf('media-transcode:v1')).status, 'resolved');
    assert.equal((await statusOf('media-transcode:v2')).status, 'open', 'ready before it failed again: still failing');
  });

  it('a step that fails does not stop the others', async () => {
    await ingestErrorEvents(db, [captionFailure('B', 'rate limited', 'v2'), deadLetter(1)], ctx());
    await job('B', 'v2', 'ar', 'ready', -10);
    const PROCESSOR = { fetch: async () => new Response('down', { status: 503 }) };
    const out = await sweepNeedsAction({ REPORTS_DB: db, SEARCH_DB: search, PROCESSOR, INTERNAL_API_KEY: 'k' }, NOW);
    assert.equal(out.captions, 1);
    assert.equal(out.deadLetters, 0);
    assert.equal((await statusOf('dlq:q-1')).status, 'open');
  });
});

describe('quiet groups', () => {
  it('resolve once a newer release ran a week without them, and reopen if they recur in a newer release', async () => {
    const db = sqliteD1();
    const day = 86400_000;
    const t0 = new Date(NOW.getTime() - 12 * day);
    const err = (message: string, release: string | undefined, at: Date) =>
      scrubEvent({ app: 'api-videos', kind: 'http', ref: newErrorRef(), message, release, occurredAt: at.toISOString(), route: '/api/watch-history/:id/progress', status: 500 })!;
    await ingestErrorEvents(db, [err('Fixed by the next release', 'r1', t0)], ctx(t0));
    await ingestErrorEvents(db, [err('Quiet, no release info', undefined, t0)], ctx(t0));
    await ingestErrorEvents(db, [err('Also quiet since r2', 'r1', t0)], { ...ctx(t0), environment: 'production' });
    // r2 of api-videos goes live 2 days later and runs without the first error
    const t1 = new Date(t0.getTime() + 2 * day);
    await ingestErrorEvents(db, [err('Something else in r2', 'r2', t1)], ctx(t1));
    // A web group, last seen in r1 of web: web never released again
    await ingestErrorEvents(db, [scrubEvent({ app: 'web', kind: 'unhandled', ref: newErrorRef(), message: 'Web quiet', release: 'w1', occurredAt: t0.toISOString() })!], ctx(t0));

    const resolved = await autoResolveQuietGroups(db, NOW);
    const statusOf = async (message: string) => (await db.prepare('SELECT status FROM error_groups WHERE message = ?').bind(message).first<{ status: string }>())!.status;
    assert.equal(await statusOf('Fixed by the next release'), 'resolved');
    assert.equal(await statusOf('Also quiet since r2'), 'resolved', 'same app: r2 ran after it too');
    assert.equal(await statusOf('Quiet, no release info'), 'new', 'no release: never auto-resolved (it could not reopen)');
    assert.equal(await statusOf('Web quiet'), 'new', 'web has had no newer release');
    assert.equal(await statusOf('Something else in r2'), 'new', 'quiet, but nothing newer than r2 has run');
    assert.equal(resolved, 2);
    const counts = await errorCounts(db, true, NOW);
    assert.equal(counts.newRecent, 0, 'quiet groups leave the badge');
    assert.equal(counts.quiet, 3);

    // Recurs in a newer release: back to new
    const t2 = new Date(NOW.getTime() + 3600_000);
    await ingestErrorEvents(db, [err('Fixed by the next release', 'r3', t2)], ctx(t2));
    assert.equal(await statusOf('Fixed by the next release'), 'new');
    const activity = (await db.prepare("SELECT body FROM error_group_activity WHERE kind = 'status' AND actor_id = 'auto'").all<{ body: string }>()).results;
    assert.ok(activity.some((a) => /no events for 7 days, and release r2 ran since/.test(a.body)));
  });

  it('never resolves a group with open items', async () => {
    const db = sqliteD1();
    const old = new Date(NOW.getTime() - 10 * 86400_000);
    await ingestErrorEvents(db, [scrubEvent({ ...deadLetter(1), release: 'p1', occurredAt: old.toISOString() })!], ctx(old));
    await ingestErrorEvents(db, [scrubEvent({ app: 'processor', kind: 'http', ref: newErrorRef(), message: 'later', release: 'p2', occurredAt: new Date(old.getTime() + 86400_000).toISOString() })!], ctx(new Date(old.getTime() + 86400_000)));
    assert.equal(await autoResolveQuietGroups(db, NOW), 0);
  });

  // QA D1 cost audit (2026-12, #2289): the release lookup walked every release of the app per group
  it('finds the newer release by index seek on first_seen, not by walking every release of the app', async () => {
    const db = sqliteD1();
    const seen: string[] = [];
    const spy = { ...db, prepare: (sql: string) => (seen.push(sql), db.prepare(sql)), batch: db.batch } as unknown as D1Database;
    await autoResolveQuietGroups(spy, NOW);
    const sweep = seen.find((sql) => sql.includes('FROM error_releases r'));
    assert.ok(sweep, 'the sweep query ran');
    const plan = (await db.prepare(`EXPLAIN QUERY PLAN ${sweep}`).bind(NOW.toISOString(), 500).all<{ detail: string }>()).results.map((r) => r.detail);
    assert.ok(plan.some((d) => /idx_error_releases_first_seen \(environment=\? AND app=\? AND first_seen>\?\)/.test(d)), plan.join(' | '));
    assert.ok(!plan.some((d) => /TEMP B-TREE/.test(d)), 'ordered by the index, no sort');
  });

  it('uses indexes (no full table scan) for cron sweeps, invite sync, retention prune, queue tab, and errors list', async () => {
    const base = sqliteD1();
    const recorded: { sql: string; args: unknown[] }[] = [];
    const wrapStmt = (sql: string, stmt: D1PreparedStatement, args: unknown[] = []): D1PreparedStatement => ({
      bind: (...next: unknown[]) => wrapStmt(sql, stmt.bind(...next), next),
      first: async <T>(col?: string) => {
        recorded.push({ sql, args });
        return (col === undefined ? stmt.first<T>() : stmt.first<T>(col)) as Promise<T | null>;
      },
      all: async <T>() => {
        recorded.push({ sql, args });
        return stmt.all<T>();
      },
      run: async () => {
        recorded.push({ sql, args });
        return stmt.run();
      },
      _exec: () => {
        recorded.push({ sql, args });
        return (stmt as unknown as { _exec: () => unknown })._exec();
      },
      raw: stmt.raw,
    } as unknown as D1PreparedStatement);
    const spyDb = {
      prepare: (sql: string) => wrapStmt(sql, base.prepare(sql)),
      batch: async (list: D1PreparedStatement[]) => base.batch(list),
    } as unknown as D1Database;

    const searchDb = {
      prepare: () => ({ bind: () => ({ all: async () => ({ results: [] }) }) }),
    } as unknown as D1Database;
    const queue = { sendBatch: async () => {} };

    await backfillCauseKeys(spyDb);
    await sweepNeedsAction({ REPORTS_DB: spyDb, SEARCH_DB: searchDb }, NOW);
    await retireCaptionReviewActions(spyDb, NOW);
    await scheduleInviteSyncs({ REPORTS_DB: spyDb, AUTH_REQUESTS_QUEUE: queue as never }, NOW.getTime());
    await listErrorQueue(spyDb, undefined, { tab: 'action', limit: 50, offset: 0 });
    await listErrorGroups(spyDb, { limit: 50, offset: 0 }, NOW);
    await openActionCount(spyDb, false);
    await errorCounts(spyDb, false, NOW);
    await pruneErrorData(spyDb, NOW);

    const explainPlans = async (substr: string) => {
      const matched = recorded.filter((q) => q.sql.includes(substr));
      assert.ok(matched.length > 0, `expected query matching ${substr}`);
      const plans: string[] = [];
      for (const q of matched) {
        const res = await base.prepare(`EXPLAIN QUERY PLAN ${q.sql}`).bind(...q.args).all<{ detail: string }>();
        plans.push((res.results ?? []).map((r) => r.detail).join(' | '));
      }
      return plans;
    };

    const bareTableScan = (table: string) => new RegExp(`\\bSCAN ${table}\\b(?! USING (?:COVERING )?INDEX)`);
    for (const plan of await explainPlans('FROM error_actions WHERE cause_key IS NULL')) {
      assert.match(plan, /idx_error_actions_cause_null/);
      assert.doesNotMatch(plan, bareTableScan('error_actions'));
    }
    for (const plan of await explainPlans("WHERE status IN ('open', 'retrying') AND item_key GLOB")) {
      assert.doesNotMatch(plan, bareTableScan('error_actions'));
    }
    for (const plan of await explainPlans("WHERE app = 'processor' AND item_key GLOB")) {
      assert.doesNotMatch(plan, bareTableScan('error_actions'));
    }
    for (const plan of await explainPlans('FROM creator_invites')) {
      assert.doesNotMatch(plan, bareTableScan('creator_invites'));
    }
    for (const plan of await explainPlans('ORDER BY g.first_seen ASC, g.id LIMIT ? OFFSET ?')) {
      assert.match(plan, /idx_error_groups_first_seen/);
      assert.doesNotMatch(plan, /TEMP B-TREE FOR ORDER BY/);
    }
    for (const plan of await explainPlans('ORDER BY g.last_seen DESC LIMIT ? OFFSET ?')) {
      assert.match(plan, /idx_error_groups_last_seen/);
      assert.doesNotMatch(plan, /TEMP B-TREE FOR ORDER BY/);
    }
    for (const plan of await explainPlans('SELECT COALESCE(SUM(a.cnt), 0) AS n')) {
      assert.doesNotMatch(plan, /idx_error_groups_test_status|AUTOMATIC COVERING INDEX/);
    }
    for (const plan of await explainPlans('FROM error_groups g WHERE g.test = 0')) {
      assert.doesNotMatch(plan, /idx_error_groups_test_status|AUTOMATIC COVERING INDEX/);
    }
    for (const plan of await explainPlans('DELETE FROM error_diagnostics')) {
      assert.doesNotMatch(plan, bareTableScan('error_diagnostics'));
    }
  });

  it('skips error_rate writes for unsampled background repeats', async () => {
    const db = sqliteD1();
    const rateWrites: string[] = [];
    const spyDb = {
      prepare: (sql: string) => {
        if (/INTO error_rate/i.test(sql)) rateWrites.push(sql);
        return db.prepare(sql);
      },
      batch: (list: D1PreparedStatement[]) => db.batch(list),
    } as unknown as D1Database;

    const repeat = (i: number) =>
      scrubEvent({
        app: 'processor',
        kind: 'http',
        ref: newErrorRef(),
        message: "Today's caption budget is spent",
        occurredAt: new Date(NOW.getTime() + i * 1000).toISOString(),
        shown: false,
      })!;

    // First ERROR_SAMPLE_LIMITS.alwaysKeep (20) events record grp: rate counters
    const initial = Array.from({ length: 20 }, (_, i) => repeat(i));
    await ingestErrorEvents(spyDb, initial, ctx(NOW));
    const writesAfterInitial = rateWrites.length;
    assert.equal(writesAfterInitial, 20);

    // Subsequent background repeats with random >= sampleRate must not bump error_rate at all
    await ingestErrorEvents(spyDb, [repeat(20), repeat(21), repeat(22)], ctx(NOW));
    assert.equal(rateWrites.length, writesAfterInitial);
  });
});
