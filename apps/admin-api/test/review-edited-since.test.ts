/**
 * A post edited while its review was open (docs/specs/VIDEO-REVIEW.md §8), from the reviewer's Approve to what their
 * page is told, with the real review routes of api-videos behind admin-api: nothing is approved, and the review ends.
 */
import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { VIDEO_REVIEW_SETTINGS_KEY, clearVideoReviewSettingsCache } from '@al-ummah/shared-types';
import { createReviewInternalRouter } from '../../api-videos/src/endpoints/review/reviewInternal';
import { reviewConflictOf } from '../../admin-web/src/lib/review-names';
import reviewRouter from '../src/routers/review.router';
import { errorEnvelope } from '../src/middleware/error-envelope';
import { sqliteD1 } from './d1-sqlite';
import { MemoryR2 } from './r2-fake';

const AT = '2026-01-01T00:00:00.000Z';
const KEY = 'posts/ch/p1.json';
const picture = (name: string) => ({ id: name, image: { url: `https://images.alummahnow.net/community/ch/${name}.jpg`, alt: 'A card', width: 10, height: 10 }, heading: null, body: null, position: 'bottom' });
const review = (status: string, reviewId: string, more: object = {}) => ({ status, reviewId, timing: 'pre', since: AT, ...more });

function setup(post: object, row: object = {}) {
  const db = sqliteD1();
  const posts = new MemoryR2();
  const queued: any[] = [];
  const events: string[] = [];
  const stored = { id: 'p1', channelId: 'ch', userId: 'u1', type: 'cards', title: 'Cards', content: 'After', slides: [picture('new')], status: 'published', visibility: 'public', createdAt: AT, updatedAt: AT, ...post };
  const settings = new MemoryR2();
  const ready = Promise.all([posts.put(KEY, JSON.stringify(stored)), settings.put(VIDEO_REVIEW_SETTINGS_KEY, JSON.stringify({ mode: 'enforce' }))]);
  const videosEnv = { community_posts: posts, global_settings: settings, VIDEO_REVIEW_ALLOWED: 'true', MODERATION_QUEUE: { send: async (m: any) => void queued.push(m.payload) }, queue: { send: async () => {} } };
  const videos = new Hono().route('/internal/review', createReviewInternalRouter() as never);
  const env = {
    REPORTS_DB: db,
    global_settings: settings,
    INTERNAL_API_KEY: 'k',
    VIDEOS: {
      fetch: async (url: string, init?: RequestInit) => {
        const { pathname } = new URL(url);
        return pathname.startsWith('/internal/review/images/') ? videos.request(pathname, init, videosEnv as never) : Response.json({ success: true, result: { items: [], users: [] } });
      },
    },
    PROCESSOR: { fetch: async (_: string, init: RequestInit) => (events.push(JSON.parse(String(init.body)).event), Response.json({ queued: true }, { status: 202 })) },
  };
  const values = { id: 'r1', subject_type: 'post', subject_id: 'ch/p1', channel_id: 'ch', owner_id: 'u1', status: 'in_review', mode: 'enforce', timing: 'pre', route: 'hold', created_at: AT, updated_at: AT, sla_due_at: AT, ...row };
  db.prepare(`INSERT INTO content_reviews (${Object.keys(values).join(', ')}) VALUES (${Object.keys(values).map(() => '?').join(', ')})`).bind(...Object.values(values)).run();
  const app = new Hono();
  app.use('*', errorEnvelope);
  app.use('*', async (c, next) => {
    c.set('auth' as never, { userId: 'rev1', roles: ['content_reviewer'], payload: {} } as never);
    await next();
  });
  app.route('/api/review', reviewRouter as never);
  const ask = async (path: string, body?: object, lang = 'en') => {
    await ready;
    const res = await app.request(path, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', 'accept-language': lang }, ...(body ? { body: JSON.stringify(body) } : {}) }, env as never);
    return { status: res.status, body: (await res.json()) as any };
  };
  return {
    queued,
    events,
    decide: (decision: string, lang?: string) => ask('/api/review/r1/decision', { decision, version: 1, ...(decision === 'reject' ? { reasonCode: 'other' } : {}) }, lang),
    waiting: async () => (await ask('/api/review/queue?tab=action_needed')).body.result.items.map((r: any) => r.id),
    row: async () => ({ ...(await db.prepare('SELECT status, decision, decided_at, decided_by, deciding_id, assigned_to FROM content_reviews WHERE id = ?').bind('r1').first<any>()) }),
    actions: async () => (await db.prepare('SELECT action FROM moderation_actions ORDER BY rowid').all<any>()).results!.map((a) => a.action),
    post: async () => JSON.parse(await (await posts.get(KEY))!.text()),
  };
}
const ENDED = { status: 'shadow', decision: null, decided_at: null, decided_by: null, deciding_id: null, assigned_to: null };

beforeEach(() => clearVideoReviewSettingsCache());

describe('a decision on a version of a post that was edited since', () => {
  it('approving a held post: the new version is checked, and this review ends undecided', async () => {
    const t = setup({ review: review('in_review', 'r1', { editedAt: AT }) }, { assigned_to: 'rev1', claim_expires_at: '2099-01-01T00:00:00.000Z' });
    assert.deepEqual(await t.waiting(), ['r1']);
    const answer = await t.decide('approve');
    assert.deepEqual([answer.status, answer.body.code], [409, 'edited_since']);
    assert.deepEqual(reviewConflictOf(answer.body), { code: 'edited_since', waits: true });
    assert.equal(answer.body.message, 'This post was edited after you opened it. The new version is being checked.');
    assert.deepEqual(await t.row(), ENDED);
    assert.deepEqual(await t.waiting(), []);
    assert.deepEqual([await t.actions(), t.events], [['review_closed_edited'], ['decided']]);
    const post = await t.post();
    assert.equal(post.review.status, 'checking');
    assert.notEqual(post.review.reviewId, 'r1');
    assert.equal(t.queued.find((q) => !q.closed).reviewId, post.review.reviewId);
  });

  for (const decision of ['approve', 'reject']) {
    it(`${decision} on an edit that a later edit replaced`, async () => {
      const t = setup({ review: review('approved', 'r0'), editReview: review('checking', 'r2') });
      const answer = await t.decide(decision, 'ar');
      assert.deepEqual([answer.status, answer.body.code], [409, 'edited_since']);
      assert.deepEqual(reviewConflictOf(answer.body), { code: 'edited_since', waits: true });
      assert.deepEqual([await t.row(), await t.waiting()], [ENDED, []]);
      const post = await t.post();
      assert.deepEqual([post.content, post.review.reviewId, post.editReview.reviewId], ['After', 'r0', 'r2']);
    });
  }

  it('when the new version is through already, the page is not told that it is being checked', async () => {
    const t = setup({ review: review('approved', 'r0') });
    const answer = await t.decide('approve');
    assert.deepEqual(reviewConflictOf(answer.body), { code: 'edited_since', waits: false });
    assert.match(answer.body.message, /nothing left to decide/);
    assert.deepEqual(await t.row(), ENDED);
  });

  it('a post under a takedown is not called edited, and its review stays as it is', async () => {
    const t = setup({ review: review('in_review', 'r2'), csamTakedown: { caseId: 'c1', at: AT } });
    const answer = await t.decide('approve');
    assert.deepEqual([answer.status, answer.body.code], [409, 'videos_refused']);
    assert.equal((await t.row()).status, 'in_review');
  });

  it('a held post that nobody edited is approved as before', async () => {
    const t = setup({ review: review('in_review', 'r1') });
    assert.equal((await t.decide('approve')).status, 200);
    assert.deepEqual([(await t.row()).status, (await t.post()).review.status], ['approved', 'approved']);
  });
});
