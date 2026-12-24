/**
 * POST /api/review/audit/capture: screenshots and screen recordings in the native Admin apps, in the admin audit log
 * (real schema on node:sqlite). The bodies are the ones the released apps send.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import reviewRouter from '../src/routers/review.router';
import { cleanAuditQuery, readAuditActions, readAuditFeed } from '../src/lib/audit/feed';
import { CAPTURE_REPEAT_MS, CAPTURES_PER_HOUR, parseCapture, recordCapture } from '../src/lib/review/capture';
import { ReviewError } from '../src/lib/review/queue';
import { adminMiddleware } from '../src/middleware/auth';
import { sqliteD1 } from './d1-sqlite';

const INSTALL = '3F2504E0-4F89-41D3-9A0C-0305E82C3301';
const AT = new Date('2026-12-24T09:00:00.000Z');
const reviewer = { id: 'rev1', roles: ['content_reviewer'] };

async function setup() {
  const db = sqliteD1();
  const insert = (id: string, escalate = 0, type = 'video', subject = 'v1') =>
    db.prepare("INSERT INTO content_reviews (id, subject_type, subject_id, channel_id, owner_id, status, mode, timing, created_at, updated_at, sla_due_at, nsfw, escalate) VALUES (?, ?, ?, 'ch1', 'u1', 'in_review', 'enforce', 'pre', ?, ?, ?, 0, ?)").bind(id, type, subject, AT.toISOString(), AT.toISOString(), AT.toISOString(), escalate).run();
  await insert('r1');
  await insert('r2', 1, 'livestream', 'ls1');
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('auth' as never, { userId: 'rev1', roles: (c.req.header('x-test-roles') ?? 'content_reviewer').split(','), payload: {} } as never);
    await next();
  });
  app.use('/api/*', adminMiddleware as never);
  app.route('/api/review', reviewRouter as never);
  const post = async (body: unknown, roles?: string) => {
    const res = await app.request('/api/review/audit/capture', { method: 'POST', headers: { 'content-type': 'application/json', ...(roles ? { 'x-test-roles': roles } : {}) }, body: typeof body === 'string' ? body : JSON.stringify(body) }, { REPORTS_DB: db } as never);
    return { status: res.status, headers: res.headers, body: (await res.json()) as any };
  };
  const rows = async () => (await db.prepare('SELECT actor_id, action, target_type, target_id, metadata FROM admin_audit_log ORDER BY rowid').all<any>()).results!.map((r) => ({ ...r }));
  return { db, post, rows };
}

describe('capture audit: what the released apps send', () => {
  const apps: [string, Record<string, unknown>][] = [
    ['Apple, a review open', { event: 'screenshot', installId: INSTALL, reviewId: 'r1' }],
    ['Apple, the queue', { event: 'recording_started', installId: INSTALL }],
    ['Android, a review open', { event: 'screenshot', installId: INSTALL.toLowerCase(), reviewId: 'r1' }],
    ['Android, the queue', { event: 'screenshot', installId: INSTALL.toLowerCase() }],
    ['Windows, a review open', { event: 'recording_stopped', reviewId: 'r1', installId: INSTALL }],
    ['Windows, the queue', { event: 'recording_stopped', reviewId: null, installId: INSTALL }],
  ];
  for (const [name, body] of apps) {
    it(name, async () => {
      const t = await setup();
      const res = await t.post(body);
      assert.deepEqual([res.status, res.body], [200, { success: true, result: { recorded: true } }]);
      const isOpen = !!body.reviewId;
      assert.deepEqual(await t.rows(), [{
        actor_id: 'rev1', action: `review_capture.${body.event}`, target_type: isOpen ? 'video' : 'review_queue', target_id: isOpen ? 'v1' : '',
        metadata: JSON.stringify({ installId: body.installId, ...(isOpen ? { reviewId: 'r1' } : {}) }),
      }]);
    });
  }
});

describe('capture audit: who and what', () => {
  const body = { event: 'screenshot', installId: INSTALL, reviewId: 'r1' };

  it('whoever may open the review queue, nobody else', async () => {
    for (const roles of ['content_reviewer', 'senior_reviewer', 'moderator', 'admin']) assert.equal((await (await setup()).post(body, roles)).status, 200, roles);
    for (const roles of ['user', 'creator']) {
      const t = await setup();
      assert.equal((await t.post(body, roles)).status, 403, roles);
      assert.deepEqual(await t.rows(), []);
    }
  });

  it('refuses anything else in the body, an actor above all', async () => {
    const t = await setup();
    const bad = ['{oops', [], null, {}, { ...body, actorId: 'someone' }, { ...body, userId: 'someone' }, { ...body, event: 'print' }, { ...body, event: undefined }, { ...body, installId: undefined }, { ...body, installId: 'short' }, { ...body, installId: 12345678 }, { ...body, reviewId: '' }, { ...body, reviewId: '../r1' }, { ...body, reviewId: 7 }];
    for (const each of bad) assert.equal((await t.post(each)).status, 400, JSON.stringify(each));
    assert.deepEqual(await t.rows(), []);
  });

  it('a review that does not exist is a 404', async () => {
    const t = await setup();
    assert.equal((await t.post({ ...body, reviewId: 'gone' })).status, 404);
    assert.deepEqual(await t.rows(), []);
  });

  it('a review they escalated a moment ago can still be on their screen', async () => {
    const t = await setup();
    assert.equal((await t.post({ ...body, reviewId: 'r2' })).status, 200);
    assert.deepEqual((await t.rows()).map((r) => [r.target_type, r.target_id]), [['livestream', 'ls1']]);
  });

  it('a retry is stored once, also when both arrive together; the next screenshot is a new row', async () => {
    const t = await setup();
    const input = parseCapture(body);
    const at = (ms: number) => new Date(AT.getTime() + ms);
    await Promise.all([recordCapture(t.db as never, reviewer, input, AT), recordCapture(t.db as never, reviewer, input, AT)]);
    await recordCapture(t.db as never, reviewer, input, at(CAPTURE_REPEAT_MS - 1));
    assert.equal((await t.rows()).length, 1);
    await recordCapture(t.db as never, { ...reviewer, id: 'rev2' }, input, at(1));
    await recordCapture(t.db as never, reviewer, { ...input, installId: 'another-device' }, at(1));
    await recordCapture(t.db as never, reviewer, input, at(CAPTURE_REPEAT_MS));
    assert.equal((await t.rows()).length, 4);
  });

  it('a person has an hourly limit; a repeat of a stored event is still answered', async () => {
    const t = await setup();
    const input = parseCapture(body);
    const at = (n: number) => new Date(AT.getTime() + n * CAPTURE_REPEAT_MS);
    for (let n = 0; n < CAPTURES_PER_HOUR; n++) await recordCapture(t.db as never, reviewer, input, at(n));
    await assert.rejects(recordCapture(t.db as never, reviewer, input, at(CAPTURES_PER_HOUR)), (e: ReviewError) => e.status === 429 && e.code === 'rate_limited');
    assert.deepEqual(await recordCapture(t.db as never, reviewer, input, new Date(at(CAPTURES_PER_HOUR - 1).getTime() + 1)), { recorded: true });
    await recordCapture(t.db as never, { ...reviewer, id: 'rev2' }, input, at(CAPTURES_PER_HOUR));
    await recordCapture(t.db as never, reviewer, input, new Date(AT.getTime() + 3_600_000 + CAPTURE_REPEAT_MS));
    assert.equal((await t.rows()).length, CAPTURES_PER_HOUR + 2);
  });

  it('over HTTP the limit is a 429 with Retry-After', async () => {
    const t = await setup();
    for (let n = 0; n < CAPTURES_PER_HOUR; n++) {
      await t.db.prepare("INSERT INTO admin_audit_log (id, actor_id, action, target_type, target_id, metadata, created_at) VALUES (?, 'rev1', 'review_capture.screenshot', 'review_queue', '', '{}', ?)").bind(`old${n}`, new Date().toISOString()).run();
    }
    const res = await t.post(body);
    assert.deepEqual([res.status, res.body.code, res.headers.get('retry-after')], [429, 'rate_limited', '600']);
  });
});

describe('capture audit: on the Audit page', () => {
  it('belongs to Review, on the video, and not to Settings', async () => {
    const t = await setup();
    await t.post({ event: 'screenshot', installId: INSTALL, reviewId: 'r1' });
    await t.post({ event: 'recording_started', installId: INSTALL });
    const feed = async (q: Record<string, string>) => (await readAuditFeed(t.db as never, cleanAuditQuery(q))).items;
    const review = await feed({ area: 'review' });
    assert.deepEqual(review.map((e) => [e.action, e.area, e.target]).sort(), [
      ['review_capture.recording_started', 'review', null],
      ['review_capture.screenshot', 'review', { kind: 'video', id: 'v1' }],
    ]);
    assert.deepEqual(await feed({ area: 'settings' }), []);
    assert.equal((await feed({ itemKind: 'video', itemId: 'v1' })).length, 1);
    assert.deepEqual((await readAuditActions(t.db as never)).map((a) => a.area), ['review', 'review']);
  });
});
