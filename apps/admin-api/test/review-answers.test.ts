/**
 * Answers about the findings of a review (docs/specs/VIDEO-REVIEW.md §10) on the real reports schema: who may give
 * them and when, that they decide nothing, what they are kept by, and what is left of them after another check.
 */
import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { REVIEW_MISSED_CATEGORIES, reviewTextHash } from '@al-ummah/shared-types';
import reviewRouter from '../src/routers/review.router';
import { purgeReviewMedia } from '../src/lib/review/queue';
import { adminMiddleware } from '../src/middleware/auth';
import { sqliteD1 } from './d1-sqlite';

type Json = any;

function setup() {
  const db = sqliteD1();
  const env = {
    REPORTS_DB: db,
    INTERNAL_API_KEY: 'k',
    VIDEOS: {
      fetch: async (_url: RequestInfo, init?: RequestInit) => {
        const asked = JSON.parse(String(init?.body));
        return Response.json({ success: true, result: { items: asked.items.map((i: Json) => ({ ...i, found: true, title: 'A lecture' })), users: asked.users.map((id: string) => ({ id, found: true, displayName: `Name of ${id}`, displayNameLocalized: { en: `Name of ${id}`, ar: 'اسم' } })) } });
      },
    },
  };
  const put = async (table: string, row: Record<string, unknown>) => {
    const cols = Object.keys(row);
    await db.prepare(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).bind(...Object.values(row)).run();
  };
  const review = (id: string, extra: Record<string, unknown> = {}) =>
    put('content_reviews', { id, subject_type: 'video', subject_id: 'v1', owner_id: 'u1', status: 'shadow', mode: 'shadow', route: 'hold', timing: 'pre', trigger: 'upload', prompt_version: 'p1', created_at: '2026-12-01T00:00:00Z', updated_at: 'x', checked_at: '2026-12-01T00:05:00Z', ...extra });
  const finding = (id: string, extra: Record<string, unknown> = {}) =>
    put('content_review_findings', { id, review_id: 'r1', source: 'transcript', category: 'hate', score: 0.6, at_ms: 60_000, end_ms: 120_000, text: `passage ${id}`, model: 'm', created_at: 'x', ...extra });
  const takedown = (itemId: string, type = 'video') =>
    db.prepare("INSERT INTO csam_cases (id, matched_url, url_key, source, status, detected_at, created_by, created_at, updated_at, item_type, item_id) VALUES (?, 'u', ?, 'paste', 'contained', 'x', 'a', 'x', 'x', ?, ?)").bind(`case-${itemId}`, `k-${itemId}`, type, itemId).run();
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('auth' as never, { userId: c.req.header('x-user') ?? 'rev1', roles: (c.req.header('x-roles') ?? 'content_reviewer').split(','), payload: {} } as never);
    await next();
  });
  app.use('/api/*', adminMiddleware as never);
  app.route('/api/review', reviewRouter as never);
  const call = async (method: string, path: string, body?: unknown, roles = 'content_reviewer', user = 'rev1') => {
    const res = await app.request(`/api/review${path}`, { method, headers: { 'content-type': 'application/json', 'x-roles': roles, 'x-user': user }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }, env as never);
    return { status: res.status, body: (await res.json()) as Json };
  };
  const get = async (id = 'r1', roles?: string) => (await call('GET', `/${id}`, undefined, roles)).body.result;
  const rows = async (sql: string) => (await db.prepare(sql).all<Json>()).results!;
  return { db, env, put, review, finding, takedown, call, get, rows };
}

let t: ReturnType<typeof setup>;
beforeEach(async () => {
  t = setup();
  await t.review('r1');
  await t.finding('f1');
  await t.finding('f2', { category: 'spam', score: 0.4 });
  await t.finding('f3', { source: 'frame', category: 'disturbing', score: 0.2, at_ms: 5_000, end_ms: null, text: null, media_key: 'review/v1/a/f3.jpg' });
});
const answer = (findings: unknown, value: unknown, reason?: string, roles?: string, user?: string) => t.call('PUT', '/r1/answers', { findings, answer: value, ...(reason ? { reason } : {}) }, roles, user);

describe('right and wrong', () => {
  it('answers a finding in every state, with who and when, and decides nothing', async () => {
    for (const status of ['shadow', 'in_review', 'approved', 'rejected', 'post_review', 'appealed', 'checking']) {
      await t.db.prepare('UPDATE content_reviews SET status = ?').bind(status).run();
      const before = await t.rows('SELECT * FROM content_reviews');
      const res = await answer(['f1'], 'wrong', ' A story about a battle ');
      assert.equal(res.status, 200, status);
      assert.deepEqual(res.body.result, { findings: [{ id: 'f1', answer: 'wrong' }], answers: { right: 0, wrong: 1, open: 2 } });
      assert.deepEqual(await t.rows('SELECT * FROM content_reviews'), before);
    }
    const got = await t.get();
    const { answered_at, ...rest } = got.findings.find((f: Json) => f.id === 'f1').answer;
    assert.ok(Date.parse(answered_at) > 0);
    assert.deepEqual(rest, { answer: 'wrong', reason: 'A story about a battle', answered_by_me: true, answered_by_name: 'Name of rev1', answered_by_name_en: 'Name of rev1', answered_by_name_ar: 'اسم' });
    assert.equal(got.findings.find((f: Json) => f.id === 'f2').answer, null);
    assert.deepEqual(got.answers, { right: 0, wrong: 1, open: 2 });
  });

  it('a later answer replaces the one before, null takes it back, and each is in the log', async () => {
    await answer(['f1'], 'wrong');
    await answer(['f1'], 'right', undefined, undefined, 'rev2');
    assert.equal((await t.rows('SELECT * FROM content_review_answers')).length, 1);
    assert.equal((await t.get()).findings.find((f: Json) => f.id === 'f1').answer.answered_by_me, false);
    assert.deepEqual((await answer(['f1'], null)).body.result, { findings: [{ id: 'f1', answer: null }], answers: { right: 0, wrong: 0, open: 3 } });
    assert.deepEqual((await t.rows("SELECT action, actor_id FROM moderation_actions WHERE subject_type = 'video_review' ORDER BY rowid")).map((r: Json) => [r.action, r.actor_id]), [['review_answer', 'rev1'], ['review_answer', 'rev2'], ['review_answer_removed', 'rev1']]);
  });

  it('"all" answers what is open and says which, so it can be taken back without touching an earlier answer', async () => {
    await answer(['f2'], 'right');
    const all = (await answer('all', 'wrong')).body.result;
    assert.deepEqual(all.findings.map((f: Json) => f.id).sort(), ['f1', 'f3']);
    assert.deepEqual(all.answers, { right: 1, wrong: 2, open: 0 });
    assert.deepEqual((await answer('all', 'wrong')).body.result.findings, []);
    const undone = (await answer(all.findings.map((f: Json) => f.id), null)).body.result;
    assert.deepEqual(undone.answers, { right: 1, wrong: 0, open: 2 });
  });

  it('that a picture moves is no answer of the check: it is shown, never asked about and never counted', async () => {
    await t.finding('gif', { source: 'image', category: 'animated', score: 1, at_ms: null, end_ms: null, text: null, media_key: 'https://images.alummahnow.net/a.gif', content_hash: 'h1', model: 'none' });
    const got = await t.get();
    assert.ok(got.findings.some((f: Json) => f.id === 'gif'));
    assert.equal(got.answers.open, 3);
    assert.equal((await answer(['gif'], 'right')).status, 404);
    const all = (await answer('all', 'wrong')).body.result;
    assert.deepEqual(all.findings.map((f: Json) => f.id).sort(), ['f1', 'f2', 'f3']);
    assert.deepEqual(all.answers, { right: 0, wrong: 3, open: 0 });
  });

  it('refuses what is not a request, and writes nothing when one id is not a finding of the review', async () => {
    await t.review('r2', { subject_id: 'v2' });
    await t.finding('other', { review_id: 'r2' });
    for (const [findings, value] of [[[], 'right'], ['some', 'right'], [['f1'], 'maybe'], [['f1'], undefined], [[1], 'right'], ['all', null], [Array.from({ length: 201 }, (_, i) => `x${i}`), 'right']]) {
      assert.equal((await answer(findings, value)).status, 400, JSON.stringify([findings, value]).slice(0, 60));
    }
    assert.equal((await t.call('PUT', '/r1/answers', { findings: ['f1'], answer: 'right', reason: 'x'.repeat(501) })).status, 400);
    assert.equal((await answer(['f1', 'other'], 'right')).status, 404);
    assert.equal((await t.rows('SELECT * FROM content_review_answers')).length, 0);
  });

  it('is for those who may open the review', async () => {
    await t.db.prepare('UPDATE content_reviews SET escalate = 1').run();
    assert.equal((await answer(['f1'], 'right')).status, 403);
    assert.equal((await answer(['f1'], 'right', undefined, 'senior_reviewer')).status, 200);
    assert.equal((await answer(['f1'], 'right', undefined, 'user')).status, 403);
    await t.takedown('v1');
    assert.equal((await answer(['f2'], 'right', undefined, 'senior_reviewer')).status, 404);
    assert.equal((await answer(['f2'], 'right', undefined, 'super_admin')).status, 200);
  });

  it('an appeal shows and takes the answers of the review it is about', async () => {
    await answer(['f1'], 'wrong');
    await t.review('ap', { status: 'appealed', appeal_of: 'r1', route: null });
    assert.deepEqual((await t.get('ap')).answers, { right: 0, wrong: 1, open: 2 });
    assert.equal((await t.call('PUT', '/ap/answers', { findings: ['f2'], answer: 'right' })).body.result.answers.right, 1);
    assert.deepEqual((await t.rows('SELECT DISTINCT review_id FROM content_review_answers')).map((r: Json) => r.review_id), ['r1']);
  });
});

describe('after another check', () => {
  const again = async (rows: Array<[string, Record<string, unknown>]>) => {
    await t.db.prepare('DELETE FROM content_review_findings').run();
    for (const [id, row] of rows) await t.finding(id, row);
    return Object.fromEntries((await t.get()).findings.map((f: Json) => [f.id, [f.answer?.answer ?? null, f.earlier_answer?.answer ?? null]]));
  };

  it('the same words keep their answer; others at that time only show it as an earlier one', async () => {
    await answer(['f1'], 'wrong');
    await answer(['f3'], 'right');
    assert.deepEqual(
      await again([
        ['same', { text: 'Passage, f1!' }],
        ['other-category', { category: 'spam', text: 'passage f1' }],
        ['picture', { source: 'frame', category: 'disturbing', at_ms: 6_000, end_ms: null, text: null, media_key: 'review/v1/b/x.jpg' }],
        ['far-picture', { source: 'frame', category: 'disturbing', at_ms: 9_000, end_ms: null, text: null, media_key: 'review/v1/b/y.jpg' }],
      ]),
      { same: ['wrong', null], 'other-category': [null, null], picture: [null, 'right'], 'far-picture': [null, null] },
    );
    assert.deepEqual(await again([['reworded', { text: 'something else', at_ms: 90_000, end_ms: 95_000 }], ['later', { text: 'else', at_ms: 130_000, end_ms: 140_000 }]]), { reworded: [null, 'wrong'], later: [null, null] });
    assert.deepEqual((await t.get()).answers, { right: 0, wrong: 0, open: 2 }, 'an earlier answer counts for nothing');
  });

  it('goes by the hash of the words and their surroundings when the check gives one', async () => {
    const hash = await reviewTextHash('two words', 'before two words after');
    await t.finding('h', { quote: 'two words', content_hash: hash });
    await answer(['h'], 'wrong');
    assert.deepEqual(await again([['same', { quote: 'two words', content_hash: hash, text: 'cut elsewhere' }], ['elsewhere', { quote: 'two words', content_hash: await reviewTextHash('two words', 'another place two words'), at_ms: 900_000, end_ms: 901_000 }]]), { same: ['wrong', null], elsewhere: [null, null] });
  });

  it('is still there when the words have been deleted, and keeps none of them', async () => {
    await answer(['f1'], 'wrong');
    await t.db.prepare("UPDATE content_reviews SET media_purge_after = '2000-01-01'").run();
    await t.db.prepare("UPDATE content_review_findings SET quote = 'words' WHERE id = 'f1'").run();
    await purgeReviewMedia(t.env as never);
    assert.deepEqual((await t.rows("SELECT text, quote FROM content_review_findings WHERE id = 'f1'")).map((r: Json) => ({ ...r })), [{ text: null, quote: null }]);
    assert.equal((await t.get()).answers.wrong, 1);
    await answer(['f1'], 'right');
    assert.equal((await t.rows('SELECT * FROM content_review_answers')).length, 1, 'changed under the key it had');
    assert.doesNotMatch(JSON.stringify(await t.rows('SELECT * FROM content_review_answers')), /passage/);
  });
});

describe('what the check missed', () => {
  it('is added, changed and removed, also on a review without findings', async () => {
    await t.review('empty', { subject_id: 'v9', route: 'approve' });
    const added = (await t.call('POST', '/empty/missed', { category: 'gore', atMs: 61_000, note: 'At the end' })).body.result;
    assert.deepEqual([added.category, added.at_ms, added.note, added.answered_by_me], ['gore', 61_000, 'At the end', true]);
    const changed = (await t.call('PUT', `/empty/missed/${added.id}`, { category: 'other' })).body.result;
    assert.deepEqual([changed.id, changed.category, changed.at_ms, changed.note], [added.id, 'other', null, null]);
    assert.deepEqual((await t.get('empty')).missed.map((m: Json) => m.category), ['other']);
    assert.equal((await t.call('DELETE', `/r1/missed/${added.id}`)).status, 404, 'only through its own review');
    assert.deepEqual((await t.call('DELETE', `/empty/missed/${added.id}`)).body.result, { removed: true });
    assert.equal((await t.call('DELETE', `/empty/missed/${added.id}`)).status, 404);
  });

  it('takes the listed categories, a time in the video, and a bounded number', async () => {
    for (const category of REVIEW_MISSED_CATEGORIES) assert.equal((await t.call('POST', '/r1/missed', { category })).status, 200, category);
    for (const body of [{ category: 'child_safety' }, {}, { category: 'gore', atMs: -1 }, { category: 'gore', atMs: 1.5 }, { category: 'gore', note: 5 }]) assert.equal((await t.call('POST', '/r1/missed', body)).status, 400, JSON.stringify(body));
    for (let i = REVIEW_MISSED_CATEGORIES.length; i < 50; i++) await t.call('POST', '/r1/missed', { category: 'other' });
    const refused = await t.call('POST', '/r1/missed', { category: 'other' });
    assert.deepEqual([refused.status, refused.body.code], [409, 'too_many']);
  });

  it('a sampled pass can be called clean, unless something was missed in it', async () => {
    assert.equal((await t.call('PUT', '/r1/clean', { clean: true })).status, 409);
    await t.review('ok', { subject_id: 'v5', status: 'approved', route: 'approve', sample: 1 });
    await t.review('ok2', { subject_id: 'v6', status: 'approved', route: 'approve' });
    const sampled = async () => (await t.call('GET', '/queue?tab=passed&sample=1')).body.result.items.map((r: Json) => r.id);
    assert.deepEqual(await sampled(), ['ok']);
    assert.deepEqual((await t.call('PUT', '/ok/clean', { clean: true })).body.result, { clean: true });
    assert.equal((await t.get('ok')).clean.answered_by_me, true);
    assert.deepEqual(await sampled(), []);
    await t.call('POST', '/ok/missed', { category: 'spam' });
    assert.equal((await t.get('ok')).clean, null);
    assert.equal((await t.call('PUT', '/ok/clean', { clean: true })).status, 409);
  });
});

describe('a case about the item', () => {
  const usable = async () => (await t.rows('SELECT usable FROM content_review_answers ORDER BY created_at, id')).map((r: Json) => r.usable);
  it('makes every answer about it unusable for the check, before and after', async () => {
    await answer(['f1'], 'wrong');
    assert.deepEqual(await usable(), [1]);
    await t.takedown('v1');
    assert.deepEqual(await usable(), [0]);
    await answer(['f2'], 'wrong', undefined, 'super_admin');
    assert.deepEqual(await usable(), [0, 0]);
    await answer(['f1'], 'right', undefined, 'super_admin');
    assert.deepEqual(await usable(), [0, 0]);
  });
  it('also for a post and an audio track, which a review names with what they are on', async () => {
    await t.review('post', { subject_type: 'post', subject_id: 'ch1/p1' });
    await t.review('track', { subject_type: 'audio_track', subject_id: 'v7:tabc123' });
    for (const id of ['post', 'track']) await t.call('POST', `/${id}/missed`, { category: 'spam' });
    await t.takedown('p1', 'post');
    await t.takedown('v7');
    assert.deepEqual(await usable(), [0, 0]);
  });
});

describe('what the page gets', () => {
  it('past reviews with their note and result, only those the reader may open', async () => {
    await t.review('old', { created_at: '2026-11-01T00:00:00Z', status: 'rejected', decided_at: 'x', decided_by: 'rev2', decision: 'reject', note: 'Why', escalate: 1 });
    assert.deepEqual((await t.get()).history.map((h: Json) => h.id), ['r1']);
    const old = (await t.get('r1', 'senior_reviewer')).history.find((h: Json) => h.id === 'old');
    assert.deepEqual([old.note, old.route, old.mode, old.checked_at, old.decided_by_name], ['Why', 'hold', 'shadow', '2026-12-01T00:05:00Z', 'Name of rev2']);
  });
  it('findings of older checks: a passage’s time is only near the words, and what held it is not known', async () => {
    const byId = Object.fromEntries((await t.get()).findings.map((f: Json) => [f.id, f]));
    assert.deepEqual([byId.f1.time_approx, byId.f1.quote, byId.f1.decisive], [1, null, null]);
    assert.equal(byId.f3.time_approx, 0);
    assert.equal('review_id' in byId.f1, false);
    assert.equal('thresholds' in (await t.get()).review, false);
  });
});
