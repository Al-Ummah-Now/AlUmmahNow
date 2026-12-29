/** Image results the videos API never took (review/resend.ts), against the real reports schema; the videos API is a stand-in. */
import { createLogger } from '@al-ummah/logger';
import { MessageType, normaliseVideoReviewSettings } from '@al-ummah/shared-types';
import { processDeadLetterBatch } from '../dlq/consumer';
import { handleImageReviewScan } from '../review/consumer';
import { handleImageResend, RESEND_AFTER_MS, RESEND_BATCH, resendImageResults, type ResendEnv } from '../review/resend';
import worker from '../index';
import { createSqliteD1, REPORTS_MIGRATIONS_DIR } from './sqlite-d1';

const NOW = Date.parse('2026-12-29T12:00:00Z');
const logger = createLogger('processor-test', { logLevel: 'error' });
const minutesAgo = (n: number) => new Date(NOW - n * 60_000).toISOString();

function setup() {
  const db = createSqliteD1(REPORTS_MIGRATIONS_DIR);
  const sent: any[] = [];
  const bell: any[] = [];
  const adminAlerts: any[] = [];
  const reports: any[] = [];
  const pending: Promise<unknown>[] = [];
  const state = { status: 200, result: { applied: true } as Record<string, unknown> };
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    reports.push(JSON.parse(String(init?.body)));
    return new Response('{}');
  });
  const env = {
    REPORTS_DB: db,
    VIDEOS: { fetch: async (_url: RequestInfo, init?: RequestInit) => (sent.push(JSON.parse(String(init?.body))), Response.json({ success: true, result: state.result }, { status: state.status })) },
    INTERNAL_API_KEY: 'k',
    ERRORS_INGEST_URL: 'https://admin.test/internal/errors',
    MESSAGE_QUEUE: { send: async (m: unknown) => void bell.push(m) },
    REVIEW_ALERTS_QUEUE: { send: async (m: any) => void adminAlerts.push(m.payload) },
    community_posts: { get: async () => ({ json: async () => ({ content: 'Friday &amp; more' }) }) },
    VIDEO_REVIEW_ALLOWED: 'true',
    REVIEW_PROVIDER: 'fixture',
  } as unknown as ResendEnv;
  db.raw.exec("INSERT INTO review_alert_subscribers (user_id, senior, created_at, updated_at) VALUES ('rev1', 0, 'x', 'x')");
  const add = (id: string, over: Record<string, unknown> = {}) => {
    const row: Record<string, unknown> = { id, subject_type: 'post', subject_id: `ch1/${id}`, status: 'approved', route: 'approve', mode: 'enforce', timing: 'pre', checked_at: minutesAgo(60), created_at: 'x', updated_at: 'x', ...over };
    db.raw.prepare(`INSERT INTO content_reviews (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`).run(...Object.values(row));
  };
  const row = (id: string) => db.raw.prepare('SELECT * FROM content_reviews WHERE id = ?').get(id) as Record<string, any>;
  const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p) };
  const run = () => resendImageResults(env, ctx as never, logger, NOW);
  const items = async () => (await Promise.all(pending.splice(0)), reports.flatMap((r) => r.events ?? []).map((e: any) => e.action));
  return { db, env, sent, bell, adminAlerts, state, add, row, run, items, ctx };
}

afterEach(() => jest.restoreAllMocks());

describe('the hourly step', () => {
  it('sends only results that are saved, undecided, old enough and not taken yet, once', async () => {
    const t = setup();
    t.add('due');
    t.add('fresh', { checked_at: new Date(NOW - RESEND_AFTER_MS + 1000).toISOString() });
    t.add('decided', { decided_at: 'x' });
    t.add('checking', { status: 'checking', route: null, checked_at: null });
    t.add('shadow', { status: 'shadow', mode: 'shadow' });
    t.add('video', { subject_type: 'video', subject_id: 'v1' });
    t.add('taken', { result_settled_at: 'x' });
    const version = t.row('due').version;
    expect(await t.run()).toEqual({ applied: 1, failed: 0 });
    expect(t.sent).toEqual([{ subject: 'post', subjectId: 'ch1/due', reviewId: 'due', result: 'approve' }]);
    expect(t.row('due').result_settled_at).toBeTruthy();
    expect(t.row('due').version).toBe(version);
    await t.run();
    expect(t.sent).toHaveLength(1);
    expect(t.bell).toHaveLength(0);
  });

  it('leaves everything under a child safety case alone, without a word', async () => {
    const t = setup();
    const said = (['debug', 'info', 'warn', 'error'] as const).map((level) => jest.spyOn(logger, level));
    const kase = t.db.raw.prepare("INSERT INTO csam_cases (id, matched_url, url_key, source, status, item_type, item_id, item_kind, uploader_id, detected_at, created_by, created_at, updated_at) VALUES (?, 'u', ?, 'paste', 'containing', ?, ?, ?, ?, '', '', '', '')");
    t.add('p1', { status: 'in_review', route: 'hold' });
    t.add('a1', { subject_type: 'avatar', subject_id: 'ch9' });
    t.add('u1', { subject_type: 'profile_picture', subject_id: 'usr_9' });
    kase.run('c1', 'k1', 'post', 'p1', null, null);
    kase.run('c2', 'k2', 'channel', 'ch9', null, null);
    kase.run('c3', 'k3', null, null, 'profile_image', 'usr_9');
    expect(await t.run()).toEqual({ applied: 0, failed: 0 });
    const res = await handleImageResend(new Request('https://processor.internal/x', { method: 'POST', body: JSON.stringify({ reviewId: 'p1' }) }), t.env, logger);
    expect(await res.json()).toEqual({ applied: false });
    expect([t.sent, t.bell, t.adminAlerts, await t.items()]).toEqual([[], [], [], []]);
    for (const spy of said) expect(spy).not.toHaveBeenCalled();
    expect(t.row('p1')).toMatchObject({ result_attempts: 0, result_settled_at: null });
  });

  it('alerts the reviewers of a hold that was missed, once; not of one they know', async () => {
    const t = setup();
    t.add('held', { status: 'in_review', route: 'hold', hold_cause: 'nsfw' });
    await t.run();
    await t.run();
    expect(t.bell).toHaveLength(1);
    expect(t.bell[0].payload).toMatchObject({ notificationKey: 'reviewNeeded', recipientUserId: 'rev1', dedupeKey: 'review-needed:held', params: { videoTitle: 'Friday & more' } });
    expect(t.adminAlerts).toMatchObject([{ event: 'held', reviewId: 'held', reason: 'nsfw' }]);
    t.add('known', { status: 'in_review', route: 'hold', hold_cause: 'nsfw' });
    t.state.result = { applied: true, unchanged: true };
    await t.run();
    expect(t.bell).toHaveLength(1);
    expect(t.row('known').result_settled_at).toBeTruthy();
  });

  it('is done with a result nothing waits for (404, 409)', async () => {
    for (const status of [404, 409]) {
      const t = setup();
      t.state.status = status;
      t.add('gone', { status: 'in_review', route: 'hold' });
      expect(await t.run()).toEqual({ applied: 0, failed: 0 });
      expect(t.row('gone').result_settled_at).toBeTruthy();
      expect(t.bell).toHaveLength(0);
    }
  });

  it('puts one that keeps failing on the Errors page after three rounds, and its Retry works', async () => {
    const t = setup();
    t.state.status = 503;
    t.add('r1');
    await t.run();
    await t.run();
    expect(await t.items()).toEqual([]);
    await t.run();
    const [item] = await t.items();
    expect(item).toMatchObject({ key: 'review-image-result:r1', title: 'Image check result not applied', retry: { kind: 'service', service: 'processor', path: '/internal/review/images/resend', body: { reviewId: 'r1' } } });
    await t.run();
    expect(await t.items()).toHaveLength(1);
    const retry = () => handleImageResend(new Request('https://processor.internal/internal/review/images/resend', { method: 'POST', body: JSON.stringify(item.retry.body) }), t.env, logger);
    expect((await retry()).status).toBe(502);
    expect(t.row('r1').result_settled_at).toBeNull();
    t.state.status = 200;
    const ok = await retry();
    expect([ok.status, await ok.json()]).toEqual([200, { applied: true }]);
    expect(t.row('r1').result_settled_at).toBeTruthy();
  });

  it('takes a small batch, oldest first, and failing ones do not hold up the rest', async () => {
    const t = setup();
    for (let i = 0; i < RESEND_BATCH + 5; i++) t.add(`n${i}`, { checked_at: minutesAgo(100 + i) });
    t.add('stuck', { checked_at: minutesAgo(9000), result_attempts: 9 });
    await t.run();
    expect(t.sent).toHaveLength(RESEND_BATCH);
    expect(t.sent[0].reviewId).toBe(`n${RESEND_BATCH + 4}`);
    await t.run();
    expect(t.sent.map((s) => s.reviewId).slice(RESEND_BATCH)).toEqual(['n4', 'n3', 'n2', 'n1', 'n0', 'stuck']);
  });

  it('reads through its index', async () => {
    const t = setup();
    const prepare = jest.spyOn(t.db, 'prepare');
    await t.run();
    const sql = prepare.mock.calls.map(([q]) => q).find((q) => q.includes('ORDER BY r.result_attempts'))!;
    const plan = (t.db.raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all('x', 1) as Array<{ detail: string }>).map((p) => p.detail);
    expect(plan[0]).toContain('idx_content_reviews_unsettled');
    expect(plan.join(' ')).not.toMatch(/SCAN tc|TEMP B-TREE/);
  });
});

describe('in the worker', () => {
  it('the hourly cron sends what is due, and Retry needs the internal key', async () => {
    const t = setup();
    t.add('due', { checked_at: '2026-01-01T00:00:00.000Z' });
    t.state.status = 503;
    await worker.scheduled({ cron: '17 * * * *' }, t.env as never, t.ctx as never);
    await t.items();
    const results = () => t.sent.filter((s) => s.reviewId);
    expect(results()).toMatchObject([{ reviewId: 'due' }]);
    t.state.status = 200;
    const retry = (key: string) => worker.fetch(new Request('https://processor.internal/internal/review/images/resend', { method: 'POST', headers: { 'X-API-Key': key }, body: JSON.stringify({ reviewId: 'due' }) }), t.env as never, t.ctx as never);
    expect((await retry('wrong')).status).toBe(401);
    expect(results()).toHaveLength(1);
    const res = await retry('k');
    expect([res.status, await res.json()]).toEqual([200, { applied: true }]);
  });
});

describe('the check itself', () => {
  const payload = { subject: 'post' as const, subjectId: 'ch1/p1', reviewId: 'ir1', ownerId: 'u1', channelId: 'ch1', mode: 'enforce' as const, images: ['https://images.alummahnow.net/nsfw.jpg'], text: 'A post', settings: normaliseVideoReviewSettings({ mode: 'enforce' }), queuedAt: 'x' };
  const check = (t: ReturnType<typeof setup>) => handleImageReviewScan(payload, t.env, logger, { lastAttempt: false, now: NOW });

  it('leaves nothing for the hourly step once its result is taken', async () => {
    const t = setup();
    await check(t);
    expect(t.row('ir1').result_settled_at).toBeTruthy();
    await check(t);
    expect(t.sent).toHaveLength(1);
    expect(t.bell).toHaveLength(1);
  });

  it('tells the reviewers when the second try hands it over', async () => {
    const t = setup();
    t.state.status = 503;
    expect((await check(t)).status).toBe('retry');
    expect(t.bell).toHaveLength(0);
    t.state.status = 200;
    await check(t);
    expect(t.bell).toHaveLength(1);
  });

  it('dead-lettered, it is one item, whose Retry sends the result', async () => {
    const t = setup();
    const notifications = createSqliteD1();
    await processDeadLetterBatch({ queue: 'al-ummah-now-dlq', messages: [{ id: 'q-1', body: { id: 'm', type: MessageType.ImageReviewScan, payload }, attempts: 6, ack: () => undefined, retry: () => undefined }] }, { ...t.env, NOTIFICATIONS_DB: notifications } as never, createLogger('x', { logLevel: 'fatal' as never }), NOW, t.ctx as never);
    expect(await t.items()).toMatchObject([{ key: 'review-image-result:ir1', retry: { path: '/internal/review/images/resend', body: { reviewId: 'ir1' } } }]);
  });
});
