/**
 * What the answers say about the video review (docs/specs/VIDEO-REVIEW.md §10): the limits they suggest, that a person
 * accepts one and can take it back, and that the check holds nothing before the answers show it is right often enough.
 */
import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { aboutChildren, REVIEW_LIMIT_SUGGESTED_MAX, REVIEW_PROMPT_VERSION, REVIEW_TEST_SET, reviewReadiness, suggestReviewLimit, normaliseVideoReviewSettings, type AnsweredFinding, type ReviewEvidence } from '@al-ummah/shared-types';
import reviewRouter from '../src/routers/review.router';
import { limitInForce, readAccuracy, weekOf } from '../src/lib/review/accuracy';
import { limitSuggestion } from '../src/lib/moderation/ai-feedback';
import { adminMiddleware } from '../src/middleware/auth';
import { sqliteD1 } from './d1-sqlite';

type Json = any;
const tested = (lowest: Record<string, number>) => ({ version: REVIEW_PROMPT_VERSION, lowest });
const answers = (n: number, score: number, right: boolean, extra: Partial<AnsweredFinding> = {}): AnsweredFinding[] => Array.from({ length: n }, (_, i) => ({ score, right, bulk: false, subject: `v${i}`, ...extra }));

describe('a suggested limit', () => {
  it('the test set is of the current version, and has no category about a child or of pictures', () => {
    assert.equal(REVIEW_TEST_SET.version, REVIEW_PROMPT_VERSION);
    for (const category of Object.keys(REVIEW_TEST_SET.lowest)) assert.ok(!aboutChildren(category) && !['sexual', 'gore', 'disturbing', 'violent_extremism'].includes(category), category);
  });

  const given = [...answers(20, 0.3, false), ...answers(5, 0.7, true)];

  it('avoids the wrong flags and keeps every right one and every violation of the test set', () => {
    assert.deepEqual(suggestReviewLimit('hate', given, 0.2, tested({ hate: 0.6 })), { advice: 'suggested', suggestion: { current: 0.2, suggested: 0.31, avoided: 20, of: 20, kept: 5, testSet: 0.6 } });
    assert.equal(suggestReviewLimit('hate', given, 0.2, tested({ hate: 0.3 })).advice, 'nothing_to_gain');
    assert.equal(suggestReviewLimit('hate', [...given, ...answers(1, 0.25, true)], 0.2, tested({ hate: 0.6 })).advice, 'nothing_to_gain');
  });

  it('goes no higher than 0.90, even when every confirmed flag and the test set score 1', () => {
    const sure = answers(5, 1, true);
    assert.equal(suggestReviewLimit('hate', [...answers(20, 0.89, false), ...sure], 0.2, tested({ hate: 1 })).suggestion?.suggested, REVIEW_LIMIT_SUGGESTED_MAX);
    // Some are avoided up to there, the others are not
    assert.deepEqual(suggestReviewLimit('hate', [...answers(10, 0.5, false), ...answers(10, 0.95, false), ...sure], 0.2, tested({ hate: 1 })).suggestion, { current: 0.2, suggested: 0.51, avoided: 10, of: 20, kept: 5, testSet: 1 });
    assert.equal(suggestReviewLimit('hate', [...answers(20, 0.9, false), ...sure], 0.2, tested({ hate: 1 })).advice, 'nothing_to_gain');
    assert.equal(suggestReviewLimit('hate', [...answers(20, 0.95, false), ...sure], 0.92, tested({ hate: 1 })).advice, 'nothing_to_gain');
  });

  it('is never made for child safety, from few answers, without a right one, or without a test set of this version', () => {
    for (const category of ['child_safety', 'S4', 'minor_present']) assert.equal(suggestReviewLimit(category, given, 0.2, tested({ [category]: 1 })).advice, 'child_safety');
    assert.equal(suggestReviewLimit('hate', answers(19, 0.3, false), 0.2, tested({ hate: 1 })).advice, 'few');
    assert.equal(suggestReviewLimit('hate', answers(40, 0.3, false, { subject: 'one' }), 0.2, tested({ hate: 1 })).advice, 'few');
    assert.equal(suggestReviewLimit('hate', answers(20, 0.3, false), 0.2, tested({ hate: 1 })).advice, 'never_right');
    assert.equal(suggestReviewLimit('hate', given, 0.2, tested({})).advice, 'not_tested');
    assert.equal(suggestReviewLimit('hate', given, 0.2, { version: 'older', lowest: { hate: 1 } }).advice, 'not_tested');
  });

  it('counts no "wrong" given for several at once, but a "right" given so still protects', () => {
    assert.equal(suggestReviewLimit('hate', [...answers(40, 0.3, false, { bulk: true }), ...answers(5, 0.7, true)], 0.2, tested({ hate: 1 })).advice, 'few');
    assert.equal(suggestReviewLimit('hate', [...given, ...answers(1, 0.25, true, { bulk: true })], 0.2, tested({ hate: 1 })).advice, 'nothing_to_gain');
    const flag = (harassment: number, right: boolean, bulk = false) => ({ scores: { harassment }, right, bulk });
    const titles = [...Array.from({ length: 30 }, () => flag(0.75, false, true)), flag(0.9, true)];
    assert.equal(limitSuggestion('harassment', titles, {}, 20).advice, 'few');
    assert.equal(limitSuggestion('harassment', titles.map((x) => ({ ...x, bulk: false })), {}, 20).advice, 'suggested');
    // AI moderation: no higher than 0.90 either
    const up = (wrong: number, now: number) => limitSuggestion('harassment', [...Array.from({ length: 30 }, () => flag(wrong, false)), flag(1, true)], { harassment: { mode: 'shadow', action: 'flag', enabled: true, threshold: now } }, 20);
    assert.equal(up(0.89, 0.5).suggestion?.suggested, REVIEW_LIMIT_SUGGESTED_MAX);
    for (const [wrong, now] of [[0.9, 0.5], [0.95, 0.5], [0.95, 0.92]] as const) assert.equal(up(wrong, now).advice, 'nothing_to_gain');
  });
});

describe('ready to hold videos', () => {
  const good: ReviewEvidence = { checked: 100, held: 3, heldAnswered: 3, heldWrong: 2, looked: 50, missed: 2, missedSevere: 0, noAnswer: 5 };

  it('needs every one of them', () => {
    assert.equal(reviewReadiness(good, true).ready, true);
    assert.equal(reviewReadiness({ ...good, held: 0, heldAnswered: 0, heldWrong: 0 }, true).ready, true);
    const bad: Array<[Partial<ReviewEvidence>, string]> = [[{ checked: 99, heldWrong: 1, noAnswer: 0 }, 'checked'], [{ heldAnswered: 2 }, 'held_answered'], [{ heldWrong: 3 }, 'wrongly_held_share'], [{ looked: 49 }, 'looked'], [{ missedSevere: 1 }, 'missed_severe'], [{ missed: 3 }, 'missed_share'], [{ noAnswer: 6 }, 'no_answer_share']];
    for (const [change, key] of bad) {
      const { ready, needs } = reviewReadiness({ ...good, ...change }, true);
      assert.deepEqual([ready, needs.filter((n) => !n.ok).map((n) => n.key)], [false, [key]]);
    }
  });

  it('is not reached while nobody has measured the picture check on photographs', () => {
    const { ready, needs } = reviewReadiness(good);
    assert.deepEqual([ready, needs.filter((n) => !n.ok)], [false, [{ key: 'pictures_measured', have: 0, need: 1, atMost: false, ok: false }]]);
  });

  it('is not reached by nothing', () => {
    const { needs } = reviewReadiness({ checked: 0, held: 0, heldAnswered: 0, heldWrong: 0, looked: 0, missed: 0, missedSevere: 0, noAnswer: 0 });
    assert.equal(needs.some((n) => n.ok), false);
  });
});

function setup(settings?: Json) {
  const db = sqliteD1();
  let stored: string | null = settings ? JSON.stringify(settings) : null;
  const env = {
    REPORTS_DB: db,
    INTERNAL_API_KEY: 'k',
    global_settings: {
      get: async () => (stored === null ? null : { text: async () => stored, json: async () => JSON.parse(stored!) }),
      put: async (_key: string, value: string) => void (stored = value),
    },
  };
  let n = 0;
  const put = async (table: string, row: Record<string, unknown>) => {
    const cols = Object.keys(row);
    await db.prepare(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).bind(...Object.values(row)).run();
  };
  const answer = (extra: Record<string, unknown>) =>
    put('content_review_answers', { id: `a${n++}`, review_id: `r${n}`, subject_type: 'video', subject_id: `v${n}`, category: 'hate', flag_key: `k${n}`, score: 0.6, prompt_version: REVIEW_PROMPT_VERSION, answer: 'wrong', answered_by: 'x', created_at: '2026-12-23T00:00:00Z', updated_at: '2026-12-23T00:00:00Z', ...extra });
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('auth' as never, { userId: 'admin1', roles: (c.req.header('x-roles') ?? 'admin').split(','), payload: {} } as never);
    await next();
  });
  app.use('/api/*', adminMiddleware as never);
  app.route('/api/review', reviewRouter as never);
  const call = async (method: string, path: string, body?: unknown, roles = 'admin') => {
    const res = await app.request(`/api/review${path}`, { method, headers: { 'content-type': 'application/json', 'x-roles': roles }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }, env as never);
    return { status: res.status, body: (await res.json()) as Json };
  };
  const log = async () => ((await db.prepare("SELECT details_json FROM moderation_actions WHERE action = 'config_change' ORDER BY rowid").all<Json>()).results ?? []).map((r: Json) => JSON.parse(r.details_json));
  return { db, put, answer, call, log, settings: () => (stored ? JSON.parse(stored) : null) };
}

let t: ReturnType<typeof setup>;
beforeEach(() => {
  t = setup();
});

describe('GET /accuracy', () => {
  it('counts right, wrong and missed per category and week, of the current version only', async () => {
    await t.answer({ answer: 'right' });
    await t.answer({});
    await t.answer({ bulk: 1, updated_at: '2026-12-15T00:00:00Z' });
    await t.answer({ answer: 'missed', category: 'gore' });
    await t.answer({ answer: 'clean', category: 'none' });
    await t.answer({ prompt_version: 'older' });
    await t.answer({ usable: 0 });
    const r = await readAccuracy(t.db as never, normaliseVideoReviewSettings({}), new Date('2026-12-25T12:00:00Z'));
    const of = Object.fromEntries(r.categories.map((x) => [x.category, x]));
    assert.deepEqual([of.hate!.right, of.hate!.wrong, of.hate!.bulk, of.hate!.missed], [1, 2, 1, 0]);
    assert.deepEqual(of.hate!.weeks, [{ week: '2026-12-14', right: 0, wrong: 1 }, { week: '2026-12-21', right: 1, wrong: 1 }]);
    assert.deepEqual([of.gore!.missed, of.none], [1, undefined]);
    assert.equal(r.readiness.ready, false);
  });

  const check = async (id: string, route = 'approve', extra: Record<string, unknown> = {}) =>
    t.put('content_reviews', { id, subject_type: 'video', subject_id: `s-${id}`, status: 'shadow', mode: 'shadow', route, hold_cause: route === 'hold' ? 'risk' : null, prompt_version: REVIEW_PROMPT_VERSION, created_at: 'x', updated_at: 'x', checked_at: '2026-12-24T00:00:00Z', ...extra });
  const flag = (review: string, id: string, extra: Record<string, unknown> = {}) =>
    t.put('content_review_findings', { id, review_id: review, source: 'transcript', category: 'hate', score: 0.6, content_hash: `h-${id}`, decisive: 1, model: 'm', created_at: 'x', ...extra });
  const say = (review: string, id: string | null, answer: string, extra: Record<string, unknown> = {}) => t.answer({ review_id: review, subject_id: `s-${review}`, finding_id: id, ...(id ? { flag_key: `h-${id}` } : {}), answer, ...extra });
  const evidence = async () => (await readAccuracy(t.db as never, normaliseVideoReviewSettings({}), new Date('2026-12-25T12:00:00Z'))).evidence;

  it('a held video is settled by one right flag, or by every flag that holds it being wrong', async () => {
    for (const id of ['right', 'wrong', 'half', 'bulk-right', 'bulk-wrong', 'open']) {
      await check(id, 'hold');
      await flag(id, `${id}-1`);
      await flag(id, `${id}-2`);
      await flag(id, `${id}-3`, { decisive: 0 });
    }
    await say('right', 'right-1', 'right');
    for (const n of [1, 2]) await say('wrong', `wrong-${n}`, 'wrong');
    await say('half', 'half-1', 'wrong');
    for (const n of [1, 2]) await say('bulk-right', `bulk-right-${n}`, 'right', { bulk: 1 });
    // The flag was written anew by a second check: the same words, another id
    for (const n of [1, 2]) await say('bulk-wrong', `bulk-wrong-${n}`, 'wrong', { bulk: 1, finding_id: 'older' });
    await say('open', 'open-3', 'wrong');
    assert.deepEqual(await evidence(), { checked: 6, held: 6, heldAnswered: 3, heldWrong: 2, looked: 0, missed: 0, missedSevere: 0, noAnswer: 0 });
    await t.db.prepare("UPDATE content_reviews SET decision = 'approve' WHERE id = 'open'").run();
    await t.db.prepare("UPDATE content_reviews SET decision = 'reject' WHERE id = 'half'").run();
    assert.deepEqual([(await evidence()).heldAnswered, (await evidence()).heldWrong], [5, 3]);
  });

  it('a video that passes only since its flag was called wrong still counts as held wrongly', async () => {
    await check('again');
    await say('again', 'gone', 'wrong');
    await check('weak');
    await say('weak', 'gone-2', 'wrong', { score: 0.05 });
    assert.deepEqual([(await evidence()).held, (await evidence()).heldWrong], [1, 1]);
  });

  it('counts each video once, by this version only, and a check without an answer as that', async () => {
    await check('a', 'hold', { hold_cause: 'check_failed' });
    await check('a2', 'approve', { subject_id: 's-a', checked_at: '2026-12-25T00:00:00Z' });
    await check('b', 'hold', { hold_cause: 'budget' });
    await check('old', 'hold', { prompt_version: 'older' });
    await check('post', 'approve', { subject_type: 'post' });
    const got = await evidence();
    assert.deepEqual([got.checked, got.held, got.noAnswer], [2, 0, 1]);
  });

  it('looked at: passed videos only; something severe that was missed counts anywhere', async () => {
    for (const id of ['clean', 'missed', 'unseen']) await check(id);
    await check('held', 'hold');
    await say('clean', null, 'clean', { category: 'none' });
    await say('missed', null, 'missed', { category: 'spam' });
    await say('held', null, 'missed', { category: 'gore' });
    const got = await evidence();
    assert.deepEqual([got.looked, got.missed, got.missedSevere], [2, 1, 1]);
  });

  it('nothing under a takedown is counted', async () => {
    await check('case', 'hold');
    await t.db.prepare("INSERT INTO csam_cases (id, matched_url, url_key, source, status, detected_at, created_by, created_at, updated_at, item_type, item_id) VALUES ('c', 'u', 'k', 'paste', 'contained', 'x', 'a', 'x', 'x', 'video', 's-case')").run();
    assert.equal((await evidence()).checked, 0);
  });

  it('is for admins', async () => {
    assert.equal((await t.call('GET', '/accuracy')).status, 200);
    assert.equal((await t.call('GET', '/accuracy', undefined, 'content_reviewer')).status, 403);
    assert.equal((await t.call('PUT', '/limits', { category: 'hate', limit: null, from: null }, 'content_reviewer')).status, 403);
  });

  it('knows the week of a day, and the limit in force', () => {
    assert.deepEqual(['2026-12-20', '2026-12-21', '2026-12-27T23:00:00Z'].map(weekOf), ['2026-12-14', '2026-12-21', '2026-12-21']);
    assert.equal(limitInForce('gore', normaliseVideoReviewSettings({})), 0.1);
    assert.equal(limitInForce('hate', normaliseVideoReviewSettings({ categoryLimits: { hate: 0.4 } })), 0.4);
  });
});

describe('PUT /limits', () => {
  it('refuses a limit the answers do not suggest, and one that changed in between', async () => {
    for (let i = 0; i < 25; i++) await t.answer({ score: 0.3 });
    for (const category of ['hate', 'child_safety', 'S4']) {
      const r = await t.call('PUT', '/limits', { category, limit: 0.5, from: null });
      assert.deepEqual([r.status, r.body.code ?? r.body.error?.code], [409, 'not_suggested'], JSON.stringify(r.body));
    }
    assert.equal((await t.call('PUT', '/limits', { category: 'hate', limit: null, from: 0.4 })).status, 409);
    for (const body of [{}, { category: 'hate', limit: 2, from: null }, { category: 'a b', limit: null, from: null }, { category: 'hate', limit: 0, from: null }]) assert.equal((await t.call('PUT', '/limits', body)).status, 400);
    assert.equal(t.settings(), null);
  });

  it('accepts no limit above 0.90, and a lower one always', async () => {
    for (let i = 0; i < 25; i++) await t.answer({ score: 0.89 });
    for (let i = 0; i < 5; i++) await t.answer({ score: 1, answer: 'right' });
    for (const limit of [0.91, 1]) assert.equal((await t.call('PUT', '/limits', { category: 'hate', limit, from: null })).status, 409);
    assert.equal(t.settings(), null);
    assert.equal((await t.call('PUT', '/limits', { category: 'hate', limit: REVIEW_LIMIT_SUGGESTED_MAX, from: null })).status, 200);
    t = setup({ mode: 'shadow', categoryLimits: { hate: 0.97 } });
    assert.equal((await t.call('PUT', '/limits', { category: 'hate', limit: 0.95, from: 0.97 })).status, 200);
    assert.equal((await t.call('PUT', '/limits', { category: 'hate', limit: null, from: 0.95 })).status, 200);
  });

  it('takes a limit back at any time, with both values in the log', async () => {
    t = setup({ mode: 'shadow', categoryLimits: { hate: 0.5, spam: 0.6 } });
    assert.deepEqual((await t.call('PUT', '/limits', { category: 'hate', limit: 0.3, from: 0.5 })).body.result, { category: 'hate', limit: 0.3, previous: 0.5 });
    assert.equal((await t.call('PUT', '/limits', { category: 'hate', limit: null, from: 0.3 })).status, 200);
    assert.deepEqual(t.settings().categoryLimits, { spam: 0.6 });
    assert.deepEqual(await t.log(), [{ limit: { category: 'hate', from: 0.5, to: 0.3 } }, { limit: { category: 'hate', from: 0.3, to: null } }]);
  });

  it('cannot be gone around through the settings', async () => {
    await t.call('PUT', '/settings', { categoryLimits: { hate: 0.9 } });
    assert.equal(t.settings()?.categoryLimits?.hate, undefined);
  });
});

describe('PUT /settings', () => {
  it('does not start holding while the answers do not show it is right, unless an admin says so again', async () => {
    for (const mode of ['enforce', 'enforce_nsfw']) {
      const r = await t.call('PUT', '/settings', { mode });
      assert.equal(r.status, 409);
      assert.match(JSON.stringify(r.body), /not_ready.*readiness|readiness.*not_ready/);
    }
    assert.equal(t.settings(), null);
    assert.equal((await t.call('PUT', '/settings', { mode: 'enforce', confirmNotReady: true })).status, 200);
    assert.equal(t.settings().mode, 'enforce');
    assert.equal(t.settings().confirmNotReady, undefined);
    assert.equal((await t.log()).at(-1).confirmNotReady, true);
    // Already holding: other changes, and going back to recording, need nothing
    assert.equal((await t.call('PUT', '/settings', { mode: 'enforce_nsfw' })).status, 200);
    assert.equal((await t.call('PUT', '/settings', { mode: 'shadow' })).status, 200);
  });
});
