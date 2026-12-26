/**
 * Running a review's check again (docs/specs/VIDEO-REVIEW.md §6) against the real reports schema with a fake
 * api-videos: what is listed, who may, what a person's decision or claim keeps out, and what a refusal leaves.
 */
import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { REVIEW_PROMPT_VERSION } from '@al-ummah/shared-types';
import reviewRouter from '../src/routers/review.router';
import { listSql } from '../src/lib/review/check-again';
import { adminMiddleware } from '../src/middleware/auth';
import { sqliteD1 } from './d1-sqlite';

const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();

function setup() {
  const db = sqliteD1();
  const scans: Array<{ path: string; body: any }> = [];
  const api = { answer: () => Response.json({ success: true }) as Response, during: () => {} };
  const env = {
    REPORTS_DB: db,
    INTERNAL_API_KEY: 'k',
    VIDEOS: {
      fetch: async (url: RequestInfo, init?: RequestInit) => {
        const path = new URL(String(url)).pathname;
        const body = JSON.parse(String(init?.body));
        if (path === '/internal/admin/lookup') return Response.json({ success: true, result: { items: body.items.map((i: any) => ({ ...i, found: true, title: `Title ${i.id}` })), users: [] } });
        scans.push({ path, body });
        api.during();
        return api.answer();
      },
    },
  };
  const insert = (id: string, extra: Record<string, unknown> = {}) => {
    const row = { id, subject_type: 'video', subject_id: `v-${id}`, status: 'checking', mode: 'enforce', timing: 'pre', trigger: 'upload', created_at: ago(5), updated_at: ago(5), ...extra };
    const cols = Object.keys(row);
    db.prepare(`INSERT INTO content_reviews (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).bind(...Object.values(row)).run();
  };
  const failed = (id: string, extra: Record<string, unknown> = {}) => insert(id, { status: 'in_review', route: 'hold', hold_cause: 'check_failed', checked_at: ago(4), sla_due_at: ago(4), updated_at: ago(4), ...extra });
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('auth' as never, { userId: 'adm1', roles: (c.req.header('x-test-roles') ?? 'admin').split(','), payload: {} } as never);
    await next();
  });
  app.use('/api/*', adminMiddleware as never);
  app.route('/api/review', reviewRouter as never);
  const call = async (method: string, path: string, body?: unknown, roles = 'admin') => {
    const res = await app.request(`/api/review${path}`, { method, headers: { 'content-type': 'application/json', 'x-test-roles': roles }, ...(body ? { body: JSON.stringify(body) } : {}) }, env as never);
    return { status: res.status, body: (await res.json()) as any };
  };
  const row = async (id: string) => (await db.prepare('SELECT * FROM content_reviews WHERE id = ?').bind(id).first<any>()) as any;
  const run = async (...ids: string[]) => (await call('POST', '/check-again', { ids })).body.result.results;
  return { db, api, scans, insert, failed, call, row, run };
}

let t: ReturnType<typeof setup>;
beforeEach(() => (t = setup()));

describe('what is listed', () => {
  it('checks that stopped and checks that failed, by name, and nothing is changed', async () => {
    t.insert('old');
    t.insert('young', { updated_at: ago(1) });
    t.insert('again', { created_at: ago(90), updated_at: ago(0) });
    t.insert('picture', { subject_type: 'avatar' });
    t.failed('failed');
    t.failed('nudity', { hold_cause: 'nsfw' });
    t.failed('escalated', { escalate: 1 });
    t.failed('decided', { status: 'approved', decided_at: ago(1) });
    const { status, body } = await t.call('GET', '/check-again');
    assert.equal(status, 200);
    assert.equal(body.result.hours, 2);
    assert.deepEqual(body.result.stopped.items.map((r: any) => r.id), ['old']);
    assert.deepEqual(body.result.failed.items.map((r: any) => [r.id, r.title]), [['failed', 'Title v-failed']]);
    assert.equal(t.scans.length, 0);
    assert.equal((await t.row('old')).version, 1);
    assert.deepEqual((await t.call('GET', '/check-again?hours=1')).body.result.stopped.items.map((r: any) => r.id).sort(), ['old', 'young']);
  });

  it('says when there are more than it lists', async () => {
    for (let i = 0; i < 51; i++) t.insert(`r${i}`);
    const { result } = (await t.call('GET', '/check-again')).body;
    assert.equal(result.stopped.items.length, 50);
    assert.equal(result.stopped.more, true);
    assert.equal(result.failed.more, false);
  });

  it('reads by the status index, never the whole table', async () => {
    for (const kind of ['stopped', 'failed'] as const) {
      const params = kind === 'stopped' ? [ago(2), 51] : [51];
      const plan = (await t.db.prepare(`EXPLAIN QUERY PLAN ${listSql(kind, { id: 'a', roles: ['admin'] })}`).bind(...params).all<{ detail: string }>()).results!.map((r) => r.detail);
      assert.ok(plan.some((d) => d.startsWith('SEARCH r USING INDEX idx_content_reviews_queue (status=?')), plan.join('\n'));
      assert.ok(!plan.some((d) => /^SCAN r\b/.test(d)), plan.join('\n'));
    }
  });

  it('recorded results of an older version, while their pictures are kept, with about what each will cost', async () => {
    const recorded = (id: string, extra: Record<string, unknown> = {}) => t.insert(id, { status: 'shadow', mode: 'shadow', route: 'hold', hold_cause: 'risk', checked_at: ago(400), updated_at: ago(400), prompt_version: 'video-review-v1', cost_usd: 0.03, media_purge_after: ago(-72), ...extra });
    recorded('old');
    recorded('tiny', { cost_usd: 0 });
    recorded('new', { prompt_version: REVIEW_PROMPT_VERSION });
    recorded('purged', { media_purge_after: ago(1) });
    recorded('text', { trigger: 'metadata_edit' });
    recorded('live', { subject_type: 'livestream' });
    recorded('case', { subject_id: 'v-case' });
    await t.db.prepare("INSERT INTO csam_cases (id, matched_url, url_key, source, status, detected_at, created_by, created_at, updated_at, item_type, item_id) VALUES ('c', 'u', 'k', 'paste', 'contained', 'x', 'a', 'x', 'x', 'video', 'v-case')").run();
    const before = await t.row('old');
    const { older } = (await t.call('GET', '/check-again')).body.result;
    assert.deepEqual(older.items.map((i: any) => i.id).sort(), ['old', 'tiny']);
    assert.deepEqual([older.estimates, older.more], [{ old: 0.06, tiny: 0.001 }, false]);
    assert.deepEqual(await t.row('old'), before);

    t.api.answer = () => Response.json({ success: false, problem: 'media_gone' }, { status: 409 });
    assert.deepEqual(await t.run('old'), [{ id: 'old', queued: false, why: 'media_gone' }]);
    assert.deepEqual({ ...(await t.row('old')), version: 0 }, { ...before, version: 0 }, 'put back as it was');

    t.api.answer = () => Response.json({ success: true });
    assert.deepEqual(await t.run('old', 'new', 'purged'), [{ id: 'old', queued: true }, { id: 'new', queued: false, why: 'other_reason' }, { id: 'purged', queued: false, why: 'claimed' }]);
    const row = await t.row('old');
    assert.deepEqual([row.status, row.checked_at, row.route], ['shadow', null, null], 'it still only records');
    assert.equal(t.scans.at(-1)!.body.older, true);
    assert.deepEqual((await t.run('old'))[0].queued, false, 'not twice');
  });

  it('is for admins, like the settings; the request is checked', async () => {
    for (const role of ['content_reviewer', 'senior_reviewer', 'moderator']) {
      assert.equal((await t.call('GET', '/check-again', undefined, role)).status, 403, role);
      assert.equal((await t.call('POST', '/check-again', { ids: ['x'] }, role)).status, 403, role);
    }
    for (const body of [{}, { ids: [] }, { ids: [1] }, { ids: Array.from({ length: 26 }, (_, i) => `r${i}`) }, { ids: ['x'], hours: 0 }]) assert.equal((await t.call('POST', '/check-again', body)).status, 400);
    assert.equal((await t.call('GET', '/check-again?hours=abc')).status, 400);
  });
});

describe('checking again', () => {
  it('a stopped check: queued once, audited, and off the list', async () => {
    t.insert('r1');
    assert.deepEqual(await t.run('r1'), [{ id: 'r1', queued: true }]);
    assert.deepEqual(t.scans, [{ path: '/internal/review/v-r1/scan', body: { reviewId: 'r1', finished: false, textOnly: false } }]);
    assert.deepEqual(await t.run('r1'), [{ id: 'r1', queued: false, why: 'still_going' }]);
    assert.equal(t.scans.length, 1);
    assert.deepEqual((await t.call('GET', '/check-again')).body.result.stopped.items, []);
    const audits = (await t.db.prepare("SELECT * FROM moderation_actions WHERE action = 'review_check_again'").all<any>()).results!;
    assert.equal(audits.length, 1);
    assert.equal(audits[0].actor_id, 'adm1');
    assert.deepEqual(JSON.parse(audits[0].details_json), { reviewId: 'r1', was: 'stopped' });
  });

  it('a failed check: its old result is cleared, so the processor checks instead of sending it again', async () => {
    t.failed('r1');
    assert.deepEqual(await t.run('r1'), [{ id: 'r1', queued: true }]);
    const row = await t.row('r1');
    assert.deepEqual([row.status, row.route, row.checked_at, row.hold_cause, row.sla_due_at], ['checking', null, null, null, null]);
    assert.ok(row.version > 1, 'a decision on the page from before is refused');
    assert.equal(t.scans[0]!.body.finished, true);
    const jobs = (await t.db.prepare("SELECT snap FROM job_outbox WHERE src = 'review' AND id = 'r1'").all<{ snap: string }>()).results!;
    assert.equal(JSON.parse(jobs.at(-1)!.snap).status, 'checking', 'the Jobs page is told');
  });

  it('recordings and audio tracks go to their own routes', async () => {
    t.insert('live', { subject_type: 'livestream', subject_id: 's1' });
    t.insert('track', { subject_type: 'audio_track', subject_id: 'v1:tabc123' });
    await t.run('live', 'track');
    assert.deepEqual(t.scans.map((s) => s.path).sort(), ['/internal/review/audio-track/v1/tabc123/scan', '/internal/review/livestream/s1/scan']);
  });

  it('two at once: one check', async () => {
    t.failed('r1');
    const [a, b] = await Promise.all([t.run('r1'), t.run('r1')]);
    assert.equal([...a, ...b].filter((r: any) => r.queued).length, 1);
    assert.equal(t.scans.length, 1);
  });

  it('leaves alone what a person decided, holds, escalated or is deciding, and what is held for another reason', async () => {
    t.failed('decided', { status: 'rejected', decided_at: ago(1) });
    t.failed('claimed', { assigned_to: 'rev2', claim_expires_at: ago(-1) });
    t.failed('escalated', { escalate: 1 });
    t.insert('deciding', { deciding_id: 'x', deciding_until: ago(-1) });
    t.failed('nudity', { hold_cause: 'nsfw' });
    const results = await t.run('decided', 'claimed', 'escalated', 'deciding', 'nudity', 'gone');
    assert.deepEqual(results.map((r: any) => [r.id, r.why]), [['decided', 'decided'], ['claimed', 'claimed'], ['escalated', 'not_found'], ['deciding', 'claimed'], ['nudity', 'other_reason'], ['gone', 'not_found']]);
    assert.equal(t.scans.length, 0);
  });

  it('refused by api-videos, or not reached: the row is as before and nothing is audited', async () => {
    t.failed('r1');
    const before = await t.row('r1');
    t.api.answer = () => Response.json({ success: false, code: 'conflict', problem: 'still_going' }, { status: 409 });
    assert.deepEqual(await t.run('r1'), [{ id: 'r1', queued: false, why: 'still_going' }]);
    t.api.answer = () => { throw new Error('down'); };
    assert.deepEqual(await t.run('r1'), [{ id: 'r1', queued: false, why: 'not_queued' }]);
    const { version: _was, ...rest } = before;
    const { version: _is, ...now } = await t.row('r1');
    assert.deepEqual(now, rest);
    assert.equal((await t.db.prepare("SELECT COUNT(*) AS n FROM moderation_actions").first<{ n: number }>())!.n, 0);
  });

  it('a decision made while it is asked for stands', async () => {
    t.failed('r1');
    t.api.during = () => void t.db.prepare("UPDATE content_reviews SET status = 'rejected', decided_at = ? WHERE id = 'r1'").bind(ago(0)).run();
    t.api.answer = () => Response.json({ success: false, code: 'conflict', problem: 'decided' }, { status: 409 });
    assert.deepEqual(await t.run('r1'), [{ id: 'r1', queued: false, why: 'decided' }]);
    assert.equal((await t.row('r1')).status, 'rejected');
  });
});
