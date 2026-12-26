/**
 * Answers about AI moderation's flags for several at once and taken back, the same flag in a video review, and the job
 * that closes flags on edited texts (docs/specs/AI-MODERATION.md §6), on the real reports schema.
 */
import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { answerSignal, answerSignals, closeOutdated } from '../src/lib/moderation/ai-answers';
import { VIDEO_REVIEW_SETTINGS_KEY } from '@al-ummah/shared-types';
import { answerFindings, answerReviews, readFindings } from '../src/lib/review/answers';
import { aiQueueItem } from '../src/lib/queue/ai-queue';
import { purgeReviewMedia } from '../src/lib/review/queue';
import { sqliteD1 } from './d1-sqlite';

type Json = any;
let db: ReturnType<typeof sqliteD1>;
let env: Json;
const mod = { id: 'mod1', email: 'mod@example.test', roles: ['moderator'] };
const senior = { id: 'sen1', roles: ['senior_reviewer'] };
const NOW = new Date('2026-12-20T12:00:00Z');

const put = async (table: string, row: Record<string, unknown>) => {
  const cols = Object.keys(row);
  await db.prepare(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).bind(...Object.values(row)).run();
};
const signal = (id: string, extra: Record<string, unknown> = {}) =>
  put('moderation_signals', { id, subject_type: 'video', subject_id: id, surface: 'video_metadata', categories_json: '{"S10":0.8}', top_category: 'S10', top_score: 0.8, decision: 'would_flag', review_status: 'pending', prompt_version: 'mod-v2', text_at: '2026-12-01T00:00:00Z', created_at: '2026-12-01T00:00:00Z', ...extra });
const review = (id: string, extra: Record<string, unknown> = {}) =>
  put('content_reviews', { id, subject_type: 'video', subject_id: `v-${id}`, status: 'shadow', mode: 'shadow', route: 'hold', timing: 'pre', trigger: 'upload', prompt_version: 'p', created_at: '2026-12-01T00:00:00Z', updated_at: 'x', checked_at: '2026-12-01T00:05:00Z', ...extra });
const finding = (id: string, reviewId: string, extra: Record<string, unknown> = {}) =>
  put('content_review_findings', { id, review_id: reviewId, source: 'transcript', category: 'spam', score: 0.6, at_ms: 1000, end_ms: 2000, text: `passage ${id}`, quote: `words ${id}`, content_hash: `h-${id}`, model: 'm', created_at: 'x', ...extra });
const rows = async (sql: string) => (await db.prepare(sql).all<Json>()).results!.map((r) => ({ ...r }));
const one = async (id: string) => (await rows(`SELECT * FROM moderation_signals WHERE id = '${id}'`))[0];

beforeEach(() => {
  db = sqliteD1();
  env = { REPORTS_DB: db };
});

describe('one answer for several flags', () => {
  it('records what it can and says why it left out the rest', async () => {
    await signal('a');
    await signal('b');
    await signal('child', { categories_json: '{"S4":1,"S10":0.8}' });
    await signal('passed', { decision: 'none', review_status: 'n/a' });
    await signal('hidden', { decision: 'hide' });
    await signal('done');
    await answerSignal(db, 'done', 'agree', mod, { now: NOW });
    const ids = ['a', 'b', 'child', 'passed', 'hidden', 'done', 'gone'];
    const result = await answerSignals(db, ids, 'disagree', mod, false, NOW);
    assert.deepEqual(result, {
      signals: [{ id: 'a', verdict: 'disagree' }, { id: 'b', verdict: 'disagree' }],
      skipped: [{ id: 'child', reason: 'child_safety' }, { id: 'passed', reason: 'not_flagged' }, { id: 'hidden', reason: 'changes_item' }, { id: 'gone', reason: 'not_found' }],
    });
    assert.deepEqual([(await one('a')).review_status, (await one('a')).review_bulk, (await one('done')).review_status, (await one('done')).review_bulk], ['disagreed', 1, 'agreed', 0]);
    // Nothing was hidden or shown
    assert.deepEqual(await rows("SELECT * FROM moderation_actions WHERE action IN ('hide', 'restore')"), []);

    // Taken back: only what was given this way
    assert.deepEqual((await answerSignals(db, ids.slice(0, 6), null, mod, false, NOW)).signals.map((s) => s.id), ['a', 'b']);
    assert.deepEqual([(await one('a')).review_status, (await one('a')).handled_at, (await one('done')).review_status], ['pending', null, 'agreed']);
  });

  it('an item under a takedown is not there', async () => {
    await signal('a');
    await put('csam_cases', { id: 'c', matched_url: 'u', url_key: 'k', source: 'paste', status: 'contained', detected_at: 'x', created_by: 'a', created_at: 'x', updated_at: 'x', item_type: 'video', item_id: 'a' });
    assert.deepEqual((await answerSignals(db, ['a'], 'agree', mod, false, NOW)).skipped, [{ id: 'a', reason: 'not_found' }]);
    assert.equal((await answerSignals(db, ['a'], 'agree', mod, true, NOW)).signals.length, 1);
    // Its words teach nothing
    assert.equal((await one('a')).text_hash, null);
  });
});

describe('an answer taken back', () => {
  it('leaves the item as it is and says how that is', async () => {
    await signal('a');
    await answerSignal(db, 'a', 'disagree', mod, { now: NOW });
    assert.deepEqual(await answerSignal(db, 'a', null, mod, { now: NOW }), { id: 'a', review_status: 'pending', stays: null, category: 'S10' });
    await put('moderation_actions', { id: 'x', signal_id: 'a', subject_type: 'video', subject_id: 'a', action: 'hide', actor_type: 'user', created_at: '2026-12-02T00:00:00Z' });
    await answerSignal(db, 'a', 'agree', mod, { now: NOW });
    assert.equal((await answerSignal(db, 'a', null, mod, { now: NOW }))!.stays, 'hidden');
    assert.deepEqual((await rows("SELECT action FROM moderation_actions WHERE action LIKE 'answer%'")).length, 2);
  });
});

describe('the row says what the flag is about', () => {
  it('words, field, reason and the text it was made on', async () => {
    await signal('a', { checked_text: 'the old text', found_json: JSON.stringify([{ category: 'spam', score: 0.2, quote: 'no' }, { category: 'S10', score: 0.8, quote: 'old', field: 'title', rationale: 'why' }]) });
    await signal('b');
    const { quote, field, rationale, checkedText, subjectLabelClipped } = (await aiQueueItem(db, undefined, 'a'))!;
    assert.deepEqual({ quote, field, rationale, checkedText, subjectLabelClipped }, { quote: 'old', field: 'title', rationale: 'why', checkedText: 'the old text', subjectLabelClipped: false });
    const older = (await aiQueueItem(db, undefined, 'b'))!;
    assert.deepEqual([older.quote, older.field, older.rationale, older.checkedText], [null, null, null, null]);
  });
});

describe('one flag for a title, in both places', () => {
  beforeEach(async () => {
    await signal('s');
    await review('r');
    await finding('f', 'r', { source: 'metadata', category: 'hate', signal_id: 's', field: 'title' });
  });
  it('an answer on the flag is the answer of the finding, and goes with it', async () => {
    await answerSignal(db, 's', 'disagree', mod, { now: NOW });
    assert.deepEqual(await rows('SELECT category, flag_key, answer, quote, bulk, answered_by FROM content_review_answers'), [{ category: 'hate', flag_key: 'h-f', answer: 'wrong', quote: 'words f', bulk: 0, answered_by: 'mod1' }]);
    await answerSignal(db, 's', null, mod, { now: NOW });
    assert.deepEqual(await rows('SELECT * FROM content_review_answers'), []);
  });
  it('and the other way round, except for another category of the same check', async () => {
    await answerFindings(env, mod, 'r', { findings: ['f'], answer: 'right' }, NOW);
    assert.equal((await one('s')).review_status, 'agreed');
    await answerFindings(env, mod, 'r', { findings: ['f'], answer: null }, NOW);
    assert.equal((await one('s')).review_status, 'pending');
    await finding('f2', 'r', { source: 'metadata', category: 'spam', signal_id: 's' });
    await answerFindings(env, mod, 'r', { findings: ['f2'], answer: 'wrong' }, NOW);
    assert.equal((await one('s')).review_status, 'pending');
    assert.equal((await readFindings(db, 'r'))[0]!.field, 'title');
  });
});

describe('one answer for several reviews', () => {
  beforeEach(async () => {
    for (const id of ['r1', 'r2']) await review(id);
    await review('esc', { escalate: 1 });
    await review('empty');
    await finding('a1', 'r1');
    await finding('a2', 'r1', { category: 'hate' });
    await finding('b1', 'r2');
    await finding('e1', 'esc');
  });
  it('fills what is open, decides nothing, and is taken back by name', async () => {
    await answerFindings(env, mod, 'r1', { findings: ['a1'], answer: 'right' }, NOW);
    const done = await answerReviews(env, mod, { reviews: ['r1', 'r2', 'esc', 'empty', 'gone'], answer: 'wrong' }, NOW);
    assert.deepEqual(done, {
      reviews: [{ id: 'r1', findings: ['a2'], answers: { right: 1, wrong: 1, open: 0 } }, { id: 'r2', findings: ['b1'], answers: { right: 0, wrong: 1, open: 0 } }],
      skipped: [{ id: 'esc', reason: 'senior_only' }, { id: 'empty', reason: 'nothing_open' }, { id: 'gone', reason: 'not_found' }],
    });
    assert.deepEqual(await rows('SELECT finding_id, bulk FROM content_review_answers ORDER BY finding_id'), [{ finding_id: 'a1', bulk: 0 }, { finding_id: 'a2', bulk: 1 }, { finding_id: 'b1', bulk: 1 }]);
    assert.deepEqual(await rows('SELECT DISTINCT status, decision FROM content_reviews'), [{ status: 'shadow', decision: null }]);
    await assert.rejects(answerReviews(env, mod, { reviews: ['r1'], answer: null }, NOW), { code: 'invalid_request' });
    // a1 was answered by itself: it stays
    const back = await answerReviews(env, mod, { reviews: ['r1', 'r2'], answer: null, findings: ['a1', 'a2', 'b1'] }, NOW);
    assert.deepEqual(back.reviews.map((r) => r.findings), [['a2'], ['b1']]);
    assert.equal((await answerReviews(env, senior, { reviews: ['esc'], answer: 'right' }, NOW)).reviews.length, 1);
  });
  it('the words of an answer are kept as long as the item, unless an admin set a number of days, and never about a child', async () => {
    await finding('c1', 'r2', { category: 'child_safety' });
    await answerFindings(env, mod, 'r2', { findings: ['b1', 'c1'], answer: 'right' }, NOW);
    await signal('a', { found_json: '[{"category":"S10","quote":"words a"}]', text_hash: 'h' });
    await answerSignal(db, 'a', 'agree', mod, { now: NOW });
    const quotes = () => rows('SELECT quote FROM content_review_answers ORDER BY finding_id');
    const stored = (settings: Json) => (env.global_settings = { get: async (key: string) => (key === VIDEO_REVIEW_SETTINGS_KEY && settings ? { text: async () => JSON.stringify(settings) } : null) });
    // Nothing saved, saved before the setting existed, and saved as "as long as the item"
    for (const settings of [null, { mode: 'shadow', mediaRetentionDays: 30 }, { mode: 'shadow', exampleRetentionDays: null }]) {
      stored(settings);
      await purgeReviewMedia(env, new Date(NOW.getTime() + 800 * 86_400_000));
      assert.deepEqual(await quotes(), [{ quote: 'words b1' }, { quote: null }]);
      assert.match((await one('a')).found_json, /words a/);
    }
    stored({ mode: 'shadow', exampleRetentionDays: 30 });
    assert.deepEqual(await quotes(), [{ quote: 'words b1' }, { quote: null }]);
    await purgeReviewMedia(env, new Date(NOW.getTime() + 29 * 86_400_000));
    assert.equal((await quotes())[0]!.quote, 'words b1');
    await purgeReviewMedia(env, new Date(NOW.getTime() + 31 * 86_400_000));
    assert.equal((await quotes())[0]!.quote, null);
    assert.equal((await one('a')).found_json, null);
  });
});

describe('flags on texts that were edited since', () => {
  it('counts first, then closes those whose newer text was checked, never one about a child', async () => {
    const later = { subject_id: 'v', text_at: '2026-12-03T00:00:00Z', created_at: '2026-12-03T00:00:00Z' };
    await signal('old', { subject_id: 'v' });
    await signal('child', { subject_id: 'v', categories_json: '{"S4":1}', top_category: 'S4' });
    await signal('new', later);
    await signal('w-old', { subject_id: 'w' });
    await signal('w-failed', { ...later, subject_id: 'w', decision: 'skipped', skip_reason: 'error' });
    await signal('answered', { subject_id: 'v' });
    await answerSignal(db, 'answered', 'agree', mod, { now: NOW });
    assert.deepEqual(await closeOutdated(db, false, 'admin1', NOW), { found: 1, closed: 0, more: false });
    assert.equal((await one('old')).review_status, 'pending');
    assert.deepEqual(await closeOutdated(db, true, 'admin1', NOW), { found: 1, closed: 1, more: false });
    assert.deepEqual((await rows("SELECT id FROM moderation_signals WHERE review_status = 'pending' ORDER BY id")).map((r) => r.id), ['child', 'new', 'w-failed', 'w-old']);
    assert.equal((await aiQueueItem(db, undefined, 'old'))!.state, 'recorded');
    assert.deepEqual(await closeOutdated(db, true, 'admin1', NOW), { found: 0, closed: 0, more: false });
  });
});
