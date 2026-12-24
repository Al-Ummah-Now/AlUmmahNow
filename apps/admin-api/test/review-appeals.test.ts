/**
 * Appeals keep the original review's handling (docs/specs/VIDEO-REVIEW.md §6): who may see it, the fresh sign-in,
 * the cover over its media. On the real reports schema (node:sqlite), behind the passkey middleware and the step-up
 * routes, with a fake api-videos. The appeal rows here carry `appeal_of` and no marks of their own.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { clearVideoReviewSettingsCache } from '@al-ummah/shared-types';
import { passkeyMiddleware } from '../src/middleware/passkeys';
import { registerStepUpRoutes } from '../src/middleware/step-up-routes';
import { checksToday, reviewStats } from '../src/lib/review/queue';
import reviewRouter from '../src/routers/review.router';
import { sqliteD1 } from './d1-sqlite';
import { MemoryR2 } from './r2-fake';

const HOUR = 3_600_000;
const START = Date.now() - 10 * HOUR;
const at = (hours: number) => new Date(START + hours * HOUR).toISOString();
const FRAME = 'review/v1/rev/frames/000001.jpg';

function setup() {
  clearVideoReviewSettingsCache();
  const db = sqliteD1();
  const decisions: any[] = [];
  const env = {
    REPORTS_DB: db,
    global_settings: new MemoryR2(),
    videos: new MemoryR2(),
    REVIEW_MEDIA: { get: async (key: string) => (key === FRAME ? { body: new Response('jpeg').body, httpMetadata: { contentType: 'image/jpeg' }, text: async () => 'jpeg' } : null) },
    VIDEOS: {
      fetch: async (url: RequestInfo, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body));
        if (new URL(String(url)).pathname === '/internal/admin/lookup') return Response.json({ success: true, result: { items: [], users: [] } });
        decisions.push(body);
        return Response.json({ success: true });
      },
    },
    INTERNAL_API_KEY: 'k',
  };
  env.videos.set('v1', { id: 'v1', title: 'Talk', userId: 'u1', channelId: 'ch1', review: { status: 'appealed' } });
  const insert = (id: string, hours: number, extra: Record<string, unknown> = {}) => {
    const row = { id, subject_type: 'video', subject_id: 'v1', channel_id: 'ch1', owner_id: 'u1', status: 'in_review', mode: 'enforce', timing: 'pre', created_at: at(hours), updated_at: at(hours), sla_due_at: at(hours), ...extra };
    const cols = Object.keys(row);
    return db.prepare(`INSERT INTO content_reviews (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).bind(...Object.values(row)).run();
  };
  const finding = (id: string, review: string, category: string) =>
    db.prepare("INSERT INTO content_review_findings (id, review_id, source, category, score, media_key, model, created_at) VALUES (?, ?, 'frame', ?, 0.9, ?, 'm', ?)").bind(id, review, category, FRAME, at(0)).run();
  const rejected = (extra: Record<string, unknown>) => ({ status: 'rejected', decision: 'reject', decided_by: 'someone', decided_at: at(1), ...extra });
  const appeal = (id: string, hours: number, of: string, extra: Record<string, unknown> = {}) => insert(id, hours, { status: 'appealed', trigger: 'appeal', hold_cause: 'appeal', appeal_of: of, ...extra });
  const app = new Hono();
  app.use('*', async (c, next) => {
    const roles = c.req.header('x-roles')!;
    c.set('auth' as never, { userId: roles, roles: [roles], payload: { auth_time: Math.floor(Date.now() / 1000) - Number(c.req.header('x-signed-in')), amr: ['pop'] } } as never);
    await next();
  });
  app.use('*', passkeyMiddleware as never);
  registerStepUpRoutes(app as never);
  app.route('/api/review', reviewRouter as never);
  /** Someone of this role whose sign-in is an hour old (`fresh`: a minute). */
  const as = (role: string, fresh = false) => async (path: string, body?: unknown) => {
    const res = await app.request(`/api/review${path}`, { method: body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json', 'x-roles': role, 'x-signed-in': fresh ? '60' : '3600' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, env as never);
    const text = await res.text();
    return { status: res.status, body: (/^\{/.test(text) ? JSON.parse(text) : null) as any };
  };
  const row = async (id: string) => (await db.prepare('SELECT * FROM content_reviews WHERE id = ?').bind(id).first<any>())!;
  return { db, decisions, insert, finding, rejected, appeal, as, row };
}

const ids = (answer: { body: any }): string[] => answer.body.result.items.map((r: any) => r.id);

describe('an appeal of an escalated review', () => {
  /** One appeal, and an appeal of an appeal. */
  const chains = {
    'an appeal': async (t: ReturnType<typeof setup>) => {
      await t.appeal('a', 2, 'r1');
    },
    'an appeal of an appeal': async (t: ReturnType<typeof setup>) => {
      await t.appeal('a0', 2, 'r1', t.rejected({}));
      await t.appeal('a', 3, 'a0');
    },
  };
  for (const [name, add] of Object.entries(chains)) {
    const open = async () => {
      const t = setup();
      await t.insert('r1', 0, t.rejected({ escalate: 1, nsfw: 1 }));
      await t.finding('f1', 'r1', 'minor_present');
      await add(t);
      await t.insert('plain', 1, { subject_id: 'v2' });
      return t;
    };

    it(`${name}: is in the lists and the counts of senior reviewers only`, async () => {
      const t = await open();
      assert.deepEqual(ids(await t.as('content_reviewer')('/queue')), ['plain']);
      assert.deepEqual(ids(await t.as('content_reviewer')('/queue?escalated=1')), []);
      assert.deepEqual(ids(await t.as('content_reviewer')('/queue?tab=history')), []);
      assert.deepEqual((await reviewStats(t.db as never, { id: 'x', roles: ['content_reviewer'] })).open, { in_review: 1 });
      // First for a senior although it came later, and marked as what it is
      const senior = await t.as('senior_reviewer')('/queue');
      assert.deepEqual(ids(senior), ['a', 'plain']);
      assert.deepEqual([senior.body.result.items[0].escalate, senior.body.result.items[0].nsfw], [1, 1]);
      assert.deepEqual(ids(await t.as('senior_reviewer')('/queue?escalated=1')), ['a']);
      assert.deepEqual((await reviewStats(t.db as never, { id: 'x', roles: ['senior_reviewer'] })).open, { appealed: 1, in_review: 1 });
    });

    it(`${name}: is opened, claimed, revealed and decided by senior reviewers only`, async () => {
      const t = await open();
      const plain = t.as('content_reviewer', true);
      const refused = [
        await plain('/a'),
        await plain(`/a/media?key=${encodeURIComponent(FRAME)}`),
        await plain('/a/claim', {}),
        await plain('/a/reveal', { target: 'player' }),
        await plain('/a/decision', { decision: 'escalate' }),
        await plain('/a/decision', { decision: 'reject', reasonCode: 'sexual' }),
        await plain('/a/decision', { decision: 'approve' }),
      ];
      assert.deepEqual(refused.map((r) => [r.status, r.body?.code]), refused.map(() => [403, 'senior_only']));
      assert.deepEqual([(await t.row('a')).status, t.decisions.length], ['appealed', 0]);
    });

    it(`${name}: a senior reviewer sees the findings, covered, and approves or reveals with a fresh sign-in`, async () => {
      const t = await open();
      const detail = (await t.as('senior_reviewer')('/a')).body.result;
      assert.deepEqual([detail.review.escalate, detail.review.nsfw, detail.findings.map((f: any) => f.category)], [1, 1, ['minor_present']]);
      const stale = t.as('senior_reviewer');
      for (const [path, body] of [['/a/reveal', { target: 'player' }], ['/a/decision', { decision: 'approve' }]] as const) {
        const answer = await stale(path, body);
        assert.deepEqual([answer.status, answer.body?.error], [401, 'step_up_required'], path);
      }
      assert.equal((await t.as('senior_reviewer', true)('/a/reveal', { target: 'player' })).status, 200);
      const done = await t.as('senior_reviewer', true)('/a/decision', { decision: 'approve' });
      assert.deepEqual([done.status, done.body.result.review.status, done.body.result.review.escalate], [200, 'approved', 1]);
      assert.deepEqual(ids(await t.as('content_reviewer')('/queue?tab=history')), []);
    });
  }

  it('that the original is escalated only later is noticed at the decision', async () => {
    const t = setup();
    await t.insert('r1', 0, t.rejected({}));
    await t.appeal('a', 2, 'r1');
    assert.equal((await t.as('content_reviewer')('/a')).status, 200);
    await t.db.prepare("UPDATE content_reviews SET escalate = 1 WHERE id = 'r1'").run();
    const answer = await t.as('content_reviewer')('/a/decision', { decision: 'approve' });
    assert.deepEqual([answer.status, answer.body?.code, t.decisions.length], [403, 'senior_only', 0]);
  });
});

describe('an appeal of a review that is not escalated', () => {
  it('stays with every reviewer; a minor found in the original still asks for a fresh sign-in to reveal', async () => {
    const t = setup();
    await t.insert('r1', 0, t.rejected({ nsfw: 1 }));
    await t.finding('f1', 'r1', 'minor_present');
    await t.appeal('a', 2, 'r1');
    const plain = t.as('content_reviewer');
    assert.deepEqual(ids(await plain('/queue')), ['a']);
    const { review } = (await plain('/a')).body.result;
    assert.deepEqual([review.escalate, review.nsfw], [0, 1]);
    assert.equal((await plain('/a/reveal', { target: 'player' })).status, 401);
    assert.equal((await t.as('content_reviewer', true)('/a/reveal', { target: 'player' })).status, 200);
    assert.equal((await plain('/a/decision', { decision: 'approve' })).status, 200);
  });

  it('an appeal the reviewer escalates goes to the seniors, and the original stays as it was', async () => {
    const t = setup();
    await t.insert('r1', 0, t.rejected({}));
    await t.appeal('a', 2, 'r1');
    assert.equal((await t.as('content_reviewer')('/a/decision', { decision: 'escalate' })).status, 200);
    assert.equal((await t.as('content_reviewer')('/a')).status, 403);
    assert.equal((await t.as('content_reviewer')('/r1')).status, 200);
  });
});

describe('reading what an appeal is about', () => {
  it('ends when rows point at each other or at nothing, and uses the primary key', async () => {
    const t = setup();
    await t.appeal('x', 1, 'y');
    await t.appeal('y', 2, 'x');
    await t.appeal('z', 3, 'gone');
    assert.deepEqual(ids(await t.as('content_reviewer')('/queue')), ['x', 'y', 'z']);
    assert.equal((await checksToday(t.db as never, { id: 'x', roles: ['content_reviewer'] })).checked, 0);
    const { escalatedReviewSql } = await import('@al-ummah/shared-types');
    const plan = (await t.db.prepare(`EXPLAIN QUERY PLAN SELECT * FROM content_reviews r WHERE r.id = ? AND NOT ${escalatedReviewSql('r')}`).bind('x').all<{ detail: string }>()).results!.map((p) => p.detail);
    assert.equal(plan.some((d) => /^SCAN (r|o)\b/.test(d)), false, plan.join(' | '));
  });
});
