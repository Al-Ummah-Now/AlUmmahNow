/**
 * /api/moderation/appeals: the list with its counts, one appeal and its decision, over the real schema (node:sqlite) and an
 * in-memory videos bucket: who may, what is under a takedown, and that a decision takes effect or is not recorded.
 */
import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import router from '../src/routers/moderation.router';
import { sqliteD1 } from './d1-sqlite';
import { MemoryR2 } from './r2-fake';

let db: D1Database;
let videos: MemoryR2;
/** What api-videos answers about a chat message */
let chat: () => Response;

const insert = (table: string, row: Record<string, unknown>) =>
  db.prepare(`INSERT INTO ${table} (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`).bind(...Object.values(row)).run();
const signal = (id: string, over: Record<string, unknown> = {}) =>
  insert('moderation_signals', { id, subject_type: 'comment', subject_id: `c-${id}`, parent_id: 'v1', surface: 'video_comment', author_id: 'usr_author', decision: 'hide', top_category: 'spam', review_status: 'pending', created_at: '2026-12-10T00:00:00.000Z', ...over });
const appeal = (id: string, day: number, over: Record<string, unknown> = {}) =>
  insert('moderation_appeals', { id: `ap-${id}`, signal_id: id, subject_type: 'comment', subject_id: `c-${id}`, user_id: 'usr_author', message: `Please look again at ${id}`, created_at: `2026-12-${day}T10:00:00.000Z`, ...over });
const hidden = (id: string, actor: string | null) =>
  insert('moderation_actions', { id: `hide-${id}`, signal_id: id, subject_type: 'comment', subject_id: `c-${id}`, action: 'hide', actor_type: actor ? 'user' : 'ai', actor_id: actor, created_at: '2026-12-10T00:00:00.000Z' });

const as = (roles: string[], userId = 'usr_mod') => {
  const app = new Hono();
  app.use('*', async (c, next) => { c.set('auth' as never, { userId, roles, email: 'mod@example.org', payload: {} } as never); await next(); });
  app.route('/api/moderation', router as never);
  const env = { REPORTS_DB: db, videos, INTERNAL_API_KEY: 'k', VIDEOS: { fetch: async () => chat() } };
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(`/api/moderation/appeals${path}`, { method, ...(body ? { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } } : {}) }, env as never);
    return { status: res.status, json: (await res.json().catch(() => null)) as any };
  };
  return { list: async (query = '') => (await call('GET', query)).json.result, get: (path: string) => call('GET', path), decide: (id: string, body: unknown) => call('POST', `/ap-${id}/decision`, body) };
};
const status = async (id: string) => ({ ...(await db.prepare('SELECT status, reviewer_id FROM moderation_appeals WHERE id = ?').bind(`ap-${id}`).first<any>()) });
const audit = async () => (await db.prepare("SELECT action, actor_id, reason FROM moderation_actions WHERE id NOT LIKE 'hide-%' ORDER BY rowid").all<any>()).results!.map((r) => [r.action, r.actor_id, r.reason]);
const comment = (id: string) => videos.read('v1').comments.find((c: { id: string }) => c.id === `c-${id}`);

beforeEach(async () => {
  db = sqliteD1();
  videos = new MemoryR2();
  chat = () => Response.json({ success: true, result: { found: true, changed: true } });
  videos.set('v1', { id: 'v1', comments: [{ id: 'c-a', text: 'one', status: 'held', heldBy: 'moderation' }, { id: 'c-b', text: 'two', status: 'held', heldBy: 'moderation' }] });
  await signal('a');
  await signal('b');
  await signal('cased', { parent_id: 'v-case' });
  await insert('csam_cases', { id: 'k', matched_url: 'x', url_key: 'x', source: 'paste', status: 'closed', detected_at: 'x', created_by: 'x', created_at: 'x', updated_at: 'x', item_type: 'video', item_id: 'v-case' });
  await appeal('a', 20);
  await appeal('b', 18);
  await appeal('cased', 11);
  // The check is gone: what the comment was on is not known
  await appeal('gone', 12);
});

describe('the list', () => {
  it('waiting ones oldest first, with the item, the author and what they wrote', async () => {
    const out = await as(['Moderator']).list();
    assert.deepEqual(out.items.map((i: any) => i.id), ['ap-b', 'ap-a']);
    assert.deepEqual([out.total, out.counts], [2, { action: 2, history: 0 }]);
    const [b] = out.items;
    assert.deepEqual([b.message, b.author.id, b.item.id, b.item.category, b.item.canHide, b.handled], ['Please look again at b', 'usr_author', 'b', 'spam', true, null]);
  });

  it('what is under a takedown is in no row, no count and no answer, except for super admins', async () => {
    for (const roles of [['Admin'], ['Moderator']]) {
      const staff = as(roles);
      assert.equal((await staff.list()).counts.action, 2);
      for (const id of ['cased', 'gone']) {
        assert.equal((await staff.get(`/ap-${id}`)).status, 404);
        assert.equal((await staff.decide(id, { outcome: 'upheld' })).status, 404);
        assert.equal((await status(id)).status, 'open');
      }
    }
    const owner = await as(['Super Admin']).list();
    assert.deepEqual(owner.items.map((i: any) => i.id), ['ap-cased', 'ap-gone', 'ap-b', 'ap-a']);
    assert.equal(owner.items[1].item, null);
  });

  it('decided ones by outcome and by who, newest first; the place filters both tabs', async () => {
    const mod = as(['Moderator']);
    await mod.decide('a', { outcome: 'upheld' });
    await as(['Admin'], 'usr_admin').decide('b', { outcome: 'overturned' });
    const ids = async (query: string) => (await mod.list(`?tab=history&${query}`)).items.map((i: any) => i.id);
    assert.deepEqual(await ids(''), ['ap-b', 'ap-a']);
    assert.deepEqual(await ids('outcome=upheld'), ['ap-a']);
    assert.deepEqual(await ids('actor=me'), ['ap-a']);
    assert.deepEqual((await mod.list('?type=live_chat')).counts, { action: 0, history: 0 });
  });

  it('is for staff only', async () => {
    for (const roles of [['content_reviewer'], ['creator'], []]) {
      const other = as(roles);
      assert.equal((await other.get('')).status, 403);
      assert.equal((await other.decide('a', { outcome: 'overturned' })).status, 403);
    }
    assert.equal(comment('a').status, 'held');
  });
});

describe('a decision', () => {
  it('overturned: the comment is shown again, and both are on record', async () => {
    const out = await as(['Moderator']).decide('a', { outcome: 'overturned', note: 'A joke' });
    assert.equal(out.status, 200);
    assert.equal(out.json.result.handled.outcome, 'overturned');
    assert.equal(comment('a').status, undefined);
    assert.equal(comment('b').status, 'held');
    assert.deepEqual(await status('a'), { status: 'overturned', reviewer_id: 'usr_mod' });
    assert.deepEqual(await audit(), [['restore', 'usr_mod', 'A joke'], ['appeal_overturned', 'usr_mod', 'A joke']]);
  });

  it('upheld: it stays hidden', async () => {
    assert.equal((await as(['Moderator']).decide('a', { outcome: 'upheld' })).status, 200);
    assert.equal(comment('a').status, 'held');
    assert.deepEqual(await audit(), [['appeal_upheld', 'usr_mod', null]]);
  });

  it('is made once', async () => {
    await as(['Moderator']).decide('a', { outcome: 'upheld' });
    const again = await as(['Admin'], 'usr_admin').decide('a', { outcome: 'overturned' });
    assert.deepEqual([again.status, again.json.code], [409, 'already_decided']);
    assert.equal(comment('a').status, 'held');
    assert.deepEqual(await status('a'), { status: 'upheld', reviewer_id: 'usr_mod' });
  });

  it('two at once: the first stands, and the comment is as it says', async () => {
    const get = videos.get.bind(videos);
    // While the second one is showing the comment again, the first is recorded
    videos.get = async (key: string) => {
      videos.get = get as never;
      await db.prepare("UPDATE moderation_appeals SET status = 'upheld', reviewer_id = 'usr_first', resolved_at = 'x' WHERE id = 'ap-a'").run();
      return get(key);
    };
    assert.equal((await as(['Moderator']).decide('a', { outcome: 'overturned' })).status, 409);
    assert.equal(comment('a').status, 'held');
    assert.deepEqual(await status('a'), { status: 'upheld', reviewer_id: 'usr_first' });
  });

  it('is not made by the person who hid it; the AI’s own hide is for anyone', async () => {
    await hidden('a', 'usr_mod');
    await hidden('b', null);
    const own = await as(['Moderator']).decide('a', { outcome: 'upheld' });
    assert.deepEqual([own.status, own.json.code], [403, 'different_reviewer']);
    assert.equal((await status('a')).status, 'open');
    assert.equal((await as(['Moderator'], 'usr_other').decide('a', { outcome: 'upheld' })).status, 200);
    assert.equal((await as(['Moderator']).decide('b', { outcome: 'upheld' })).status, 200);
  });

  it('nor by whoever hid it from a report, or wrote the appeal; also when its check is gone', async () => {
    const report = (id: string, moderator: string, action: string, type = 'comment') => insert('reports', { id: `r-${id}-${moderator}`, entity_type: type, entity_id: `c-${id}`, reporter_id: 'usr_x', reason: 'spam', status: 'resolved', action, moderator_id: moderator, created_at: 'x' });
    await report('a', 'usr_mod', 'removed');
    await report('b', 'usr_mod', 'dismissed');
    await report('gone', 'usr_owner', 'banned');
    const refused = async (id: string, roles: string[], userId: string) => {
      const out = await as(roles, userId).decide(id, { outcome: 'overturned' });
      assert.deepEqual([out.status, out.json.code, (await status(id)).status], [403, 'different_reviewer', 'open']);
    };
    await refused('a', ['Moderator'], 'usr_mod');
    await refused('a', ['Admin'], 'usr_author');
    await refused('gone', ['Super Admin'], 'usr_owner');
    assert.equal(comment('a').status, 'held');
    assert.equal((await as(['Moderator']).decide('b', { outcome: 'upheld' })).status, 200);

    // A report can also end in the item's deletion, a live chat message's too
    await signal('m', { subject_type: 'live_chat', surface: 'live_chat', parent_id: 's1' });
    await appeal('m', 19, { subject_type: 'live_chat' });
    await report('m', 'usr_mod', 'deleted', 'live_chat');
    await refused('m', ['Moderator'], 'usr_mod');
  });

  it('when the item cannot be shown again, nothing is recorded', async () => {
    await signal('m', { subject_type: 'live_chat', surface: 'live_chat', parent_id: 's1' });
    await appeal('m', 19, { subject_type: 'live_chat' });
    chat = () => Response.json({ success: false }, { status: 500 });
    assert.ok((await as(['Moderator']).decide('m', { outcome: 'overturned' })).status >= 500);
    assert.equal((await status('m')).status, 'open');
    chat = () => Response.json({ success: true, result: { found: true, changed: true } });
    assert.equal((await as(['Moderator']).decide('m', { outcome: 'overturned' })).status, 200);
    // Without its check there is nothing to show it by; it can still be upheld
    assert.equal((await as(['Super Admin']).decide('gone', { outcome: 'overturned' })).status, 409);
    assert.equal((await as(['Super Admin']).decide('gone', { outcome: 'upheld' })).status, 200);
  });

  it('a comment its author has deleted since: the appeal closes all the same', async () => {
    videos.set('v1', { id: 'v1', comments: [] });
    assert.equal((await as(['Moderator']).decide('a', { outcome: 'overturned' })).status, 200);
    assert.equal((await status('a')).status, 'overturned');
  });
});

describe('a comment on a post', () => {
  it('is shown again when its appeal is overturned', async () => {
    await signal('p', { subject_type: 'post_comment', subject_id: 'pc1', parent_id: 'p1', surface: 'post_comment' });
    await appeal('p', 21, { subject_type: 'post_comment', subject_id: 'pc1' });
    const out = await as(['Moderator']).decide('p', { outcome: 'overturned' });
    assert.equal(out.status, 200, JSON.stringify(out.json));
    assert.deepEqual(await status('p'), { status: 'overturned', reviewer_id: 'usr_mod' });
    assert.deepEqual((await audit()).map((a) => a[0]), ['restore', 'appeal_overturned']);
  });
});
