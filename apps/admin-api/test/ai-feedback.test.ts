/**
 * What people's answers do (docs/specs/AI-MODERATION.md §6): how often the AI is right, the suggested limits, what the
 * AI missed and "wrong, show it again" in one step, over the real router and migrations.
 */
import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { AI_MISSED_CATEGORIES, AI_MODERATION_PROMPT_VERSION, AI_SUGGESTION_MIN_ANSWERS, isChildSafetyCategory, type AiFeedbackView, type ModerationCategory, type ModerationCategoryPolicy } from '@al-ummah/shared-types';
import { limitSuggestion, type AnsweredFlag } from '../src/lib/moderation/ai-feedback';
import moderationRouter from '../src/routers/moderation.router';
import { sqliteD1 } from './d1-sqlite';
import { MemoryR2 } from './r2-fake';

const flag = (score: number, right: boolean, extra: Record<string, number> = {}): AnsweredFlag => ({ scores: { harassment: score, ...extra }, right });
const many = (n: number, make: (i: number) => AnsweredFlag) => Array.from({ length: n }, (_, i) => make(i));
const suggest = (answered: AnsweredFlag[], category: ModerationCategory = 'harassment', policies: Partial<Record<ModerationCategory, ModerationCategoryPolicy>> = {}) => limitSuggestion(category, answered, policies);

describe('the suggested limit', () => {
  // The limit of harassment is 0.7: 12 right ones from 0.9 up, 8 false alarms of which 6 are under 0.8
  const typical = [...many(12, (i) => flag(0.9 + i / 200, true)), ...many(6, (i) => flag(0.72 + i / 100, false)), flag(0.92, false), flag(0.95, false)];

  it('avoids the most false alarms without losing a right one, at the lowest limit that does', () => {
    assert.deepEqual(suggest(typical), { advice: 'suggested', suggestion: { current: 0.7, suggested: 0.78, avoided: 6, of: 8, kept: 12 } });
  });

  it('comes only with enough answers', () => {
    assert.equal(typical.length, AI_SUGGESTION_MIN_ANSWERS);
    assert.deepEqual(suggest(typical.slice(1)), { advice: 'few', suggestion: null });
  });

  it('never goes over the lowest right one, also when most false alarms are above it', () => {
    const answered = [flag(0.75, true), ...many(4, () => flag(0.74, false)), ...many(20, () => flag(0.95, false))];
    assert.deepEqual(suggest(answered).suggestion, { current: 0.7, suggested: 0.75, avoided: 4, of: 24, kept: 1 });
    assert.deepEqual(suggest([flag(0.7, true), ...many(20, () => flag(0.8, false))]), { advice: 'nothing_to_gain', suggestion: null });
  });

  it('keeps every right one at any mix of scores', () => {
    let seed = 7;
    const next = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    for (let round = 0; round < 200; round++) {
      const answered = many(30, () => flag(Math.round((0.7 + next() * 0.3) * 1000) / 1000, next() > 0.5));
      const { suggestion } = suggest(answered);
      if (!suggestion) continue;
      assert.ok(suggestion.suggested > suggestion.current && suggestion.suggested <= 1);
      assert.ok(answered.every((a) => !a.right || a.scores.harassment! >= suggestion.suggested), 'a right one is lost');
      assert.equal(answered.filter((a) => !a.right && a.scores.harassment! < suggestion.suggested).length, suggestion.avoided);
    }
  });

  it('does not count a false alarm that another category would flag anyway', () => {
    const both = [...many(12, () => flag(0.95, true)), ...many(5, () => flag(0.75, false, { spam: 0.95 })), ...many(3, () => flag(0.75, false))];
    assert.deepEqual(suggest(both).suggestion, { current: 0.7, suggested: 0.76, avoided: 3, of: 8, kept: 12 });
    // Spam is off: nothing else flags them
    const off: ModerationCategoryPolicy = { mode: 'shadow', threshold: 0.9, action: 'hide', enabled: false };
    assert.equal(suggest(both, 'harassment', { spam: off }).suggestion?.avoided, 8);
  });

  it('looks at what the limit in force flags, not at older answers under it', () => {
    const raised: ModerationCategoryPolicy = { mode: 'shadow', threshold: 0.8, action: 'flag', enabled: true };
    assert.deepEqual(suggest([...typical, ...many(4, () => flag(0.71, true))], 'harassment', { harassment: raised }), { advice: 'nothing_to_gain', suggestion: null });
  });

  it('is never made for child safety, for a check that only answers yes or no, for one that flags nothing, or when nobody ever agreed', () => {
    const guard = many(30, (i): AnsweredFlag => ({ scores: { S4: 1, S10: 1 }, right: i % 2 === 0 }));
    assert.deepEqual(suggest(guard, 'S4'), { advice: 'child_safety', suggestion: null });
    assert.deepEqual(suggest(guard, 'S10'), { advice: 'yes_no', suggestion: null });
    assert.deepEqual(suggest(typical, 'harassment', { harassment: { mode: 'shadow', threshold: 0.7, action: 'none', enabled: true } }), { advice: 'off', suggestion: null });
    assert.deepEqual(suggest(many(25, () => flag(0.8, false))), { advice: 'never_right', suggestion: null });
  });

  it('child safety is not among what one can mark as missed: that is a report', () => {
    assert.ok(!AI_MISSED_CATEGORIES.some(isChildSafetyCategory));
  });
});

function setup() {
  const db = sqliteD1();
  const videos = new MemoryR2();
  videos.data.set('v1', JSON.stringify({ id: 'v1', comments: [{ id: 'c1', text: 'a text', status: 'held', heldBy: 'moderation' }, { id: 'c2', text: 'other' }] }));
  const env = { REPORTS_DB: db, videos };
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('auth' as never, { userId: 'usr_mod', email: 'mod@example.org', roles: (c.req.header('x-test-roles') ?? 'moderator').split(','), payload: {} } as never);
    await next();
  });
  app.route('/', moderationRouter as never);
  const call = async (path: string, body?: unknown, roles = 'moderator', method = 'POST') => {
    const res = await app.request(path, { headers: { 'x-test-roles': roles, 'content-type': 'application/json' }, ...(body === undefined ? {} : { method, body: JSON.stringify(body) }) }, env);
    return { status: res.status, body: (await res.json()) as { result?: any; error?: unknown } };
  };
  const signal = (over: Record<string, unknown>) => {
    const row = {
      id: 's1', subject_type: 'comment', subject_id: 'c1', parent_id: 'v1', surface: 'video_comment', author_id: 'usr_a', channel_id: 'ch1', language: 'en', categories_json: '{"harassment":0.9}',
      top_category: 'harassment', top_score: 0.9, decision: 'flag', priority: 50, prompt_version: AI_MODERATION_PROMPT_VERSION, review_status: 'pending', text_hash: 'abc', created_at: '2026-11-08T10:00:00.000Z', ...over,
    };
    const keys = Object.keys(row);
    return db.prepare(`INSERT INTO moderation_signals (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`).bind(...Object.values(row)).run();
  };
  const caseAbout = (type: string, id: string) =>
    db
      .prepare("INSERT INTO csam_cases (id, url_key, matched_url, source, status, detected_at, created_by, item_type, item_id, created_at, updated_at) VALUES (?, ?, 'https://example.com/x', 'paste', 'closed', '2026-11-08', 'usr_s', ?, ?, '2026-11-08', '2026-11-08')")
      .bind(`case-${id}`, id, type, id)
      .run();
  const stored = async (id: string) => (await db.prepare('SELECT * FROM moderation_signals WHERE id = ?').bind(id).first<Record<string, any>>())!;
  return { db, videos, call, signal, caseAbout, stored };
}

describe('GET /ai/feedback', () => {
  let s: ReturnType<typeof setup>;
  beforeEach(() => {
    s = setup();
  });
  const feedback = async (roles?: string) => (await s.call('/ai/feedback', undefined, roles)).body.result as AiFeedbackView;

  it('the server raises no limit above 0.90, whoever asks, and leaves what was saved as it was', async () => {
    const save = async (threshold: number) => s.call('/ai/config', { policies: { spam: { threshold } } }, 'admin', 'PUT');
    const saved = async () => (await s.call('/ai/config', undefined, 'admin')).body.result.policies.spam?.threshold;
    assert.equal((await save(0.5)).status, 200);
    const refused = await save(0.95);
    assert.deepEqual([refused.status, (refused.body as any).code, await saved()], [409, 'limit_too_high', 0.5], JSON.stringify(refused.body));
    assert.deepEqual([(await save(0.9)).status, await saved()], [200, 0.9]);
    assert.deepEqual([(await save(0.3)).status, await saved()], [200, 0.3]);
  });

  it('counts answered flags per category and language, and what was marked as missed apart from them', async () => {
    await s.signal({ id: 'a', review_status: 'agreed', language: 'ar' });
    await s.signal({ id: 'b', review_status: 'agreed' });
    await s.signal({ id: 'c', review_status: 'disagreed', decision: 'would_flag' });
    await s.signal({ id: 'd', review_status: 'disagreed', language: null });
    await s.signal({ id: 'waiting' });
    // Said about something that was not flagged: no false alarm and no right flag
    await s.signal({ id: 'looked-at', decision: 'skipped', review_status: 'agreed' });
    await s.signal({ id: 'missed', decision: 'none', review_status: 'n/a', top_category: null, missed_category: 'harassment', language: 'ar' });
    await s.signal({ id: 'spam', review_status: 'agreed', top_category: 'spam', categories_json: '{"spam":0.95}' });

    const view = await feedback();
    assert.equal(view.minAnswers, 20);
    assert.deepEqual(view.categories.map((c) => c.category), ['harassment', 'spam']);
    const { total, languages, advice } = view.categories[0]!;
    assert.deepEqual(total, { answers: 4, right: 2, wrong: 2, missed: 1 });
    assert.deepEqual(languages, { ar: { answers: 1, right: 1, wrong: 0, missed: 1 }, en: { answers: 2, right: 1, wrong: 1, missed: 0 }, other: { answers: 1, right: 0, wrong: 1, missed: 0 } });
    assert.equal(advice, 'few');
  });

  it('counts nothing under a takedown for anyone but a super admin, in the numbers and in the suggestion', async () => {
    for (let i = 0; i < 20; i++) await s.signal({ id: `r${i}`, subject_id: `x${i}`, review_status: 'agreed', categories_json: '{"harassment":0.95}' });
    await s.signal({ id: 'wrong', subject_id: 'open', review_status: 'disagreed', categories_json: '{"harassment":0.72}' });
    await s.signal({ id: 'case-item', subject_id: 'secret', review_status: 'disagreed', categories_json: '{"harassment":0.73}' });
    await s.signal({ id: 'case-parent', subject_id: 'on-secret', parent_id: 'v-secret', review_status: 'agreed', categories_json: '{"harassment":0.725}' });
    await s.signal({ id: 'case-missed', subject_id: 'secret', decision: 'none', review_status: 'n/a', missed_category: 'sexual' });
    await s.signal({ id: 'case-s4', subject_id: 'secret', review_status: 'agreed', top_category: 'S4', categories_json: '{"S4":1}' });
    await s.caseAbout('comment', 'secret');
    await s.caseAbout('video', 'v-secret');

    for (const roles of ['moderator', 'admin']) {
      const view = await feedback(roles);
      assert.deepEqual(view.categories.map((c) => c.category), ['harassment'], roles);
      assert.deepEqual(view.categories[0]!.total, { answers: 21, right: 20, wrong: 1, missed: 0 });
      assert.deepEqual(view.categories[0]!.suggestion, { current: 0.7, suggested: 0.73, avoided: 1, of: 1, kept: 20 });
    }
    const all = await feedback('super_admin');
    assert.deepEqual(all.categories.map((c) => c.category).sort(), ['S4', 'harassment', 'sexual']);
    assert.equal(all.categories.find((c) => c.category === 'harassment')!.total.answers, 23);
    assert.equal(all.categories.find((c) => c.category === 'S4')!.advice, 'child_safety');
  });

  it('reads the settings as the checks do: S13 in enforce mode flags, so another category over its limit is no avoided false alarm', async () => {
    for (let i = 0; i < 20; i++) await s.signal({ id: `r${i}`, review_status: 'agreed', categories_json: '{"harassment":0.95}' });
    await s.signal({ id: 'both', review_status: 'disagreed', categories_json: '{"harassment":0.72,"S13":1}' });
    assert.equal((await feedback()).categories[0]!.advice, 'suggested');
    await s.db.prepare("INSERT INTO moderation_config (key, value, updated_at) VALUES ('policies', ?, 'x')").bind(JSON.stringify({ S13: { mode: 'enforce' } })).run();
    assert.equal((await feedback()).categories[0]!.advice, 'nothing_to_gain');
  });

  it('changes no setting', async () => {
    for (let i = 0; i < 25; i++) await s.signal({ id: `r${i}`, review_status: i ? 'disagreed' : 'agreed', categories_json: JSON.stringify({ harassment: i ? 0.75 : 0.95 }) });
    assert.equal((await feedback()).categories[0]!.advice, 'suggested');
    assert.equal((await s.db.prepare('SELECT COUNT(*) AS n FROM moderation_config').first<{ n: number }>())!.n, 0);
  });
});

describe('POST /ai/signals/:id/review with restore', () => {
  let s: ReturnType<typeof setup>;
  beforeEach(() => {
    s = setup();
  });
  const comment = (id: string) => (JSON.parse(s.videos.data.get('v1')!) as { comments: { id: string; status?: string }[] }).comments.find((c) => c.id === id);

  it('shows the item again and records that the AI was wrong', async () => {
    await s.signal({ decision: 'hide' });
    const res = await s.call('/ai/signals/s1/review', { verdict: 'disagree', restore: true });
    assert.equal(res.status, 200);
    assert.equal(comment('c1')!.status, undefined);
    const row = await s.stored('s1');
    assert.deepEqual([row.review_status, row.handled_action, row.handled_by_id], ['disagreed', 'disagree', 'usr_mod']);
    const { results } = await s.db.prepare('SELECT action FROM moderation_actions ORDER BY rowid').all<{ action: string }>();
    assert.deepEqual(results!.map((a) => a.action), ['restore', 'disagree']);
    assert.equal((await s.call('/ai/signals/s1')).body.result.item.state, 'restored');
  });

  it('records nothing when it cannot be shown again', async () => {
    await s.signal({ decision: 'hide', subject_id: 'gone' });
    assert.equal((await s.call('/ai/signals/s1/review', { verdict: 'disagree', restore: true })).status, 404);
    await s.signal({ id: 'title', subject_type: 'video', subject_id: 'v1', parent_id: null });
    assert.equal((await s.call('/ai/signals/title/review', { verdict: 'disagree', restore: true })).status, 409);
    for (const id of ['s1', 'title']) assert.deepEqual([(await s.stored(id)).review_status, (await s.stored(id)).handled_at], ['pending', null]);
  });

  it('leaves it hidden without restore, and never shows it again for "the AI is right"', async () => {
    await s.signal({ decision: 'hide' });
    await s.call('/ai/signals/s1/review', { verdict: 'disagree' });
    await s.call('/ai/signals/s1/review', { verdict: 'agree', restore: true });
    assert.equal(comment('c1')!.status, 'held');
  });
});

describe('POST /ai/signals/:id/review on a check that flagged nothing', () => {
  it('refuses an answer about a text that passed, before it shows or records anything', async () => {
    const s = setup();
    await s.signal({ decision: 'none', review_status: 'n/a' });
    for (const body of [{ verdict: 'disagree' }, { verdict: 'disagree', restore: true }, { verdict: 'agree' }]) {
      const res = await s.call('/ai/signals/s1/review', body);
      assert.equal(res.status, 409, JSON.stringify(body));
    }
    const row = await s.stored('s1');
    assert.deepEqual([row.review_status, row.reviewed_at, row.handled_at], ['n/a', null, null]);
    assert.match(s.videos.data.get('v1')!, /"status":"held"/);
    assert.equal((await s.db.prepare('SELECT COUNT(*) AS n FROM moderation_actions').first<{ n: number }>())!.n, 0);
  });

  it('one that did not run can be marked as looked at, not as wrong', async () => {
    const s = setup();
    await s.signal({ decision: 'skipped', skip_reason: 'error', top_category: null });
    assert.equal((await s.call('/ai/signals/s1/review', { verdict: 'disagree' })).status, 409);
    assert.equal((await s.call('/ai/signals/s1/review', { verdict: 'agree' })).status, 200);
    assert.equal((await s.call('/ai/signals/none/review', { verdict: 'agree' })).status, 404);
  });
});

describe('POST /ai/signals/:id/missed', () => {
  let s: ReturnType<typeof setup>;
  beforeEach(() => {
    s = setup();
  });

  it('marks a passed text, lists it as reviewed and can be taken back', async () => {
    await s.signal({ decision: 'none', review_status: 'n/a', top_category: null, categories_json: '{}' });
    assert.equal((await s.call('/ai/signals/s1/missed', { category: 'spam', note: 'an advert' })).status, 200);
    const row = await s.stored('s1');
    assert.deepEqual([row.missed_category, row.handled_action, row.handled_by_id, row.review_status], ['spam', 'missed', 'usr_mod', 'n/a']);
    const { item, signal, actions } = (await s.call('/ai/signals/s1')).body.result;
    assert.deepEqual([item.missedCategory, item.handled.outcome, item.state], ['spam', 'missed', 'passed']);
    assert.ok(!('text_hash' in signal), 'the hash leaves with no answer');
    assert.equal(actions[0].reason, 'an advert');
    assert.equal((await s.call('/ai/queue?tab=history&outcome=missed')).body.result.total, 1);

    assert.equal((await s.call('/ai/signals/s1/missed', { category: null })).status, 200);
    const back = await s.stored('s1');
    assert.deepEqual([back.missed_category, back.handled_action, back.handled_by_id, back.handled_at, back.reviewed_at], [null, null, null, null, null]);
    assert.equal((await s.call('/ai/feedback')).body.result.categories.length, 0);
  });

  it('keeps when it was said, also when the item is shown again afterwards', async () => {
    await s.signal({ decision: 'none', review_status: 'n/a' });
    await s.call('/ai/signals/s1/missed', { category: 'spam' });
    const said = await s.stored('s1');
    assert.ok(said.reviewed_at && said.reviewed_at === said.handled_at);
    await new Promise((done) => setTimeout(done, 5));
    assert.equal((await s.call('/ai/signals/s1/visibility', { hidden: false })).status, 200);
    const after = await s.stored('s1');
    assert.deepEqual([after.handled_action, after.reviewed_at], ['restore', said.reviewed_at]);
    assert.notEqual(after.handled_at, said.handled_at);
  });

  it('refuses a text that was flagged, child safety and an unknown reason', async () => {
    await s.signal({});
    assert.equal((await s.call('/ai/signals/s1/missed', { category: 'spam' })).status, 409);
    await s.signal({ id: 'p', decision: 'none', review_status: 'n/a' });
    for (const category of ['S4', 'nonsense']) assert.equal((await s.call('/ai/signals/p/missed', { category })).status, 400);
    assert.equal((await s.stored('p')).missed_category, null);
  });

  it('is not found under a takedown for anyone but a super admin, and neither is an answer', async () => {
    await s.signal({ decision: 'none', review_status: 'n/a' });
    await s.signal({ id: 'f', decision: 'hide' });
    await s.caseAbout('comment', 'c1');
    for (const roles of ['moderator', 'admin']) {
      assert.equal((await s.call('/ai/signals/s1/missed', { category: 'spam' }, roles)).status, 404);
      assert.equal((await s.call('/ai/signals/f/review', { verdict: 'disagree', restore: true }, roles)).status, 404);
    }
    assert.deepEqual([(await s.stored('s1')).missed_category, (await s.stored('f')).review_status], [null, 'pending']);
    assert.equal((await s.call('/ai/signals/s1/missed', { category: 'spam' }, 'super_admin')).status, 200);
  });

  it('an answer keeps the hash of its text, and none under a takedown', async () => {
    await s.signal({ id: 'free', subject_id: 'c2', parent_id: 'v2' });
    await s.signal({ id: 'item' });
    await s.signal({ id: 'on', subject_id: 'c3', parent_id: 'v3' });
    await s.caseAbout('comment', 'c1');
    await s.caseAbout('video', 'v3');
    for (const id of ['free', 'item', 'on']) assert.equal((await s.call(`/ai/signals/${id}/review`, { verdict: 'disagree' }, 'super_admin')).status, 200);
    assert.deepEqual([(await s.stored('free')).text_hash, (await s.stored('item')).text_hash, (await s.stored('on')).text_hash], ['abc', null, null]);
  });
});
