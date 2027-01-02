/**
 * Two reviewers on one review (issue #1297; docs/specs/VIDEO-REVIEW.md §6), against the real reports schema
 * (node:sqlite) with a fake api-videos: claims that expire, decisions made on a version, the 409 answers the web
 * and the native Admin apps read, the names on the rows, and GET /api/me. The races let every request read the
 * review before any of them writes, so only the conditional write can tell them apart.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { clearVideoReviewSettingsCache, eraseTombstoneKey, isReviewAlertPayload } from '@al-ummah/shared-types';
import meRouter from '../src/routers/me.router';
import reviewRouter from '../src/routers/review.router';
import { adminMiddleware } from '../src/middleware/auth';
import { errorEnvelope } from '../src/middleware/error-envelope';
import { sqliteD1 } from './d1-sqlite';
import { MemoryR2 } from './r2-fake';

const NOW = new Date().toISOString();
const MINUTE = 60_000;
const iso = (ms: number) => new Date(Date.now() + ms).toISOString();

const ITEMS: Record<string, object> = {
  'video:v1': { title: 'Patience', titleLocalized: { en: 'Patience', ar: 'الصبر' } },
  'channel:ch1': { title: 'Good Channel', titleLocalized: { ar: 'قناة الخير' } },
  'post:p1': { title: 'A post' },
};
const USERS: Record<string, object> = {
  rev1: { displayName: 'Amina', displayNameLocalized: { en: 'Amina', ar: 'أمينة' } },
  rev2: { displayName: 'Bilal' },
  u1: { displayName: 'Creator' },
};

function setup() {
  clearVideoReviewSettingsCache();
  const real = sqliteD1();
  const decisions: any[] = [];
  const lookups: any[] = [];
  /** What the Admin app alerts were told */
  const events: string[] = [];
  const state = { videosStatus: 200, namesDown: false, processorDown: false, during: async () => {} };
  /** Holds back the first read of a review until `n` requests have made theirs. */
  let gate: { left: number; open: () => void; opened: Promise<void> } | null = null;
  const together = (n: number) => {
    let open = () => {};
    const opened = new Promise<void>((resolve) => (open = resolve));
    gate = { left: n, open, opened };
  };
  const db = new Proxy(real, {
    get: (target, key) =>
      key !== 'prepare'
        ? Reflect.get(target, key)
        : (sql: string) => {
            const stmt = target.prepare(sql);
            if (!gate || gate.left === 0 || !/^SELECT r\.\*.* FROM content_reviews r WHERE r\.id = \?/s.test(sql)) return stmt;
            const g = gate;
            return { bind: (...p: unknown[]) => ({ first: async () => { const row = await stmt.bind(...p).first(); if (--g.left === 0) g.open(); await g.opened; return row; } }) };
          },
  });
  const env = {
    REPORTS_DB: db,
    global_settings: new MemoryR2(),
    videos: new MemoryR2(),
    channels: new MemoryR2(),
    VIDEOS: {
      fetch: async (url: RequestInfo, init?: RequestInit) => {
        const path = new URL(String(url)).pathname;
        const body = JSON.parse(String(init?.body));
        if (path === '/internal/admin/lookup') {
          lookups.push(body);
          if (state.namesDown) return new Response('{}', { status: 503 });
          return Response.json({
            success: true,
            result: {
              items: body.items.map((i: any) => ({ ...i, found: !!ITEMS[`${i.type}:${i.id}`], title: null, ownerId: null, channelName: null, ...ITEMS[`${i.type}:${i.id}`] })),
              users: body.users.map((id: string) => ({ id, found: !!USERS[id], displayName: null, ...USERS[id] })),
            },
          });
        }
        decisions.push(body);
        await state.during();
        return Response.json({ success: state.videosStatus === 200, error: 'refused' }, { status: state.videosStatus });
      },
    },
    INTERNAL_API_KEY: 'k',
    PROCESSOR: {
      fetch: async (url: string, init: RequestInit) => {
        if (state.processorDown) throw new Error('down');
        assert.equal(url, 'https://processor.internal/internal/review-alerts/events');
        const event = JSON.parse(String(init.body));
        assert.ok(isReviewAlertPayload(event));
        events.push(`${event.event} ${event.reviewId} ${event.userId}`);
        return Response.json({ queued: true }, { status: 202 });
      },
    },
  };
  const insert = (id: string, extra: Record<string, unknown> = {}) => {
    const row = { id, subject_type: 'video', subject_id: 'v1', channel_id: 'ch1', owner_id: 'u1', status: 'in_review', mode: 'enforce', created_at: NOW, updated_at: NOW, sla_due_at: NOW, ...extra };
    const cols = Object.keys(row);
    real.prepare(`INSERT INTO content_reviews (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).bind(...Object.values(row)).run();
  };
  const row = async (id = 'r1') => (await real.prepare('SELECT * FROM content_reviews WHERE id = ?').bind(id).first<any>())!;
  const set = (sql: string, ...params: unknown[]) => real.prepare(`UPDATE content_reviews SET ${sql} WHERE id = 'r1'`).bind(...params).run();
  const actions = async () => (await real.prepare('SELECT action, actor_id FROM moderation_actions ORDER BY rowid').all<any>()).results!.map((a) => `${a.action} ${a.actor_id}`);
  const erase = async (id: string) => real.prepare('INSERT INTO erased_users (user_key, erased_at) VALUES (?, 1)').bind(await eraseTombstoneKey(id)).run();
  const app = new Hono();
  app.use('*', errorEnvelope);
  app.use('*', async (c, next) => {
    c.set('auth' as never, { userId: c.req.header('x-test-user'), roles: c.req.header('x-test-roles')!.split(','), payload: {} } as never);
    await next();
  });
  app.use('/api/*', adminMiddleware as never);
  app.route('/api/review', reviewRouter as never);
  app.route('/api/me', meRouter as never);
  app.get('/api/other', (c) => c.json({}));
  const as = (user: string, roles = 'content_reviewer') => async (path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const { method = body === undefined ? 'GET' : 'POST', ...sent } = headers;
    const res = await app.request(path, { method, headers: { 'content-type': 'application/json', 'x-test-user': user, 'x-test-roles': roles, ...sent }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, env as never);
    return { status: res.status, body: (await res.json()) as any };
  };
  return { env, real, insert, row, set, erase, actions, as, amina: as('rev1'), bilal: as('rev2'), decisions, lookups, events, state, together };
}

const CLAIM = '/api/review/r1/claim';
const DECIDE = '/api/review/r1/decision';
const statuses = (answers: { status: number }[]) => answers.map((a) => a.status).sort();

describe('the Admin app alerts', () => {
  it('hear of opening, a claim but not its renewals, and a decision', async () => {
    const t = setup();
    t.insert('r1');
    await t.amina('/api/review/r1');
    assert.deepEqual(Object.keys((await t.amina(CLAIM, {})).body.result).sort(), ['assignedTo', 'claimExpiresAt']);
    await t.amina(CLAIM, {});
    await t.bilal(CLAIM, {});
    await t.amina(DECIDE, { decision: 'approve' });
    // Looking at a decided review, and undoing it, tell nobody
    await t.bilal('/api/review/r1');
    await t.amina(DECIDE, { decision: 'undo' });
    assert.deepEqual(t.events, ['opened r1 rev1', 'claimed r1 rev1', 'decided r1 rev1']);
  });

  it('hear when it is handed on to a senior reviewer', async () => {
    const t = setup();
    t.insert('r1');
    assert.equal((await t.amina(DECIDE, { decision: 'escalate' })).status, 200);
    assert.deepEqual(t.events, ['decided r1 rev1']);
  });

  it('a reviewer turns them on for themselves, both off at first, and nothing else', async () => {
    const t = setup();
    const APP = '/api/review/alerts/app';
    const put = (body: unknown, as = t.amina) => as(APP, body, { method: 'PUT' });
    assert.deepEqual((await t.amina(APP)).body.result, { push: { review_waiting: false, review_decided: false } });
    assert.equal((await put({ kind: 'review_waiting', enabled: true })).status, 200);
    assert.deepEqual((await t.amina(APP)).body.result, { push: { review_waiting: true, review_decided: false } });
    assert.deepEqual((await t.bilal(APP)).body.result, { push: { review_waiting: false, review_decided: false } });
    for (const body of [{ kind: 'costs', enabled: true }, { kind: 'review_waiting' }, null]) assert.equal((await put(body)).status, 400);
    assert.equal((await put({ kind: 'review_waiting', enabled: true }, t.as('u1', 'creator'))).status, 403);
    // The rest of the admin API stays closed to them
    assert.equal((await t.amina('/api/other')).status, 403);
  });

  it('being down never fails the reviewer', async () => {
    const t = setup();
    t.insert('r1');
    t.state.processorDown = true;
    assert.deepEqual([(await t.amina('/api/review/r1')).status, (await t.amina(CLAIM, {})).status, (await t.amina(DECIDE, { decision: 'approve' })).status], [200, 200, 200]);
  });
});

describe('a claim', () => {
  it('holds the review for 3 minutes; another reviewer is told who has it and until when', async () => {
    const t = setup();
    t.insert('r1');
    const mine = await t.amina(CLAIM, {});
    assert.equal(mine.status, 200);
    assert.equal(mine.body.result.assignedTo, 'rev1');
    const left = Date.parse(mine.body.result.claimExpiresAt) - Date.now();
    assert.ok(left > 2.9 * MINUTE && left <= 3 * MINUTE, String(left));
    const other = await t.bilal(CLAIM, {});
    assert.equal(other.status, 409);
    const { code, assignedTo, assignedToName, assignedToNameEn, assignedToNameAr, claimExpiresAt } = other.body;
    assert.deepEqual({ code, assignedTo, assignedToName, assignedToNameEn, assignedToNameAr, claimExpiresAt }, { code: 'claimed', assignedTo: 'rev1', assignedToName: 'Amina', assignedToNameEn: 'Amina', assignedToNameAr: 'أمينة', claimExpiresAt: mine.body.result.claimExpiresAt });
    assert.equal((await t.row()).assigned_to, 'rev1');
  });

  it('is renewed by its holder, and is free once it expired', async () => {
    const t = setup();
    t.insert('r1', { assigned_to: 'rev1', claim_expires_at: iso(MINUTE) });
    assert.equal((await t.amina(CLAIM, {})).status, 200);
    assert.ok(Date.parse((await t.row()).claim_expires_at) > Date.now() + 2 * MINUTE);
    await t.set('claim_expires_at = ?', iso(-1));
    assert.equal((await t.bilal(CLAIM, {})).status, 200);
    assert.equal((await t.row()).assigned_to, 'rev2');
    assert.equal((await t.amina(CLAIM, {})).body.code, 'claimed');
  });

  it('from before claims expired holds nobody out', async () => {
    const t = setup();
    t.insert('r1', { assigned_to: 'rev1' });
    assert.equal((await t.bilal('/api/review/r1')).body.result.review.assigned_to, null);
    assert.equal((await t.bilal(CLAIM, {})).status, 200);
  });

  it('two at once: one gets it', async () => {
    const t = setup();
    t.insert('r1');
    t.together(2);
    const answers = await Promise.all([t.amina(CLAIM, {}), t.bilal(CLAIM, {})]);
    assert.deepEqual(statuses(answers), [200, 409]);
    const won = answers.find((a) => a.status === 200)!.body.result;
    const lost = answers.find((a) => a.status === 409)!.body;
    assert.deepEqual([lost.code, lost.assignedTo, lost.claimExpiresAt], ['claimed', won.assignedTo, won.claimExpiresAt]);
    assert.equal((await t.row()).assigned_to, won.assignedTo);
  });

  it('does not change the version the holder decides on', async () => {
    const t = setup();
    t.insert('r1');
    await t.amina(CLAIM, {});
    assert.equal((await t.row()).version, 1);
    assert.equal((await t.amina(DECIDE, { decision: 'approve', version: 1 })).status, 200);
  });

  it('keeps other reviewers from deciding or escalating until it expires', async () => {
    const t = setup();
    t.insert('r1', { assigned_to: 'rev1', claim_expires_at: iso(MINUTE) });
    for (const decision of ['approve', 'escalate']) {
      const r = await t.bilal(DECIDE, { decision });
      assert.deepEqual([r.status, r.body.code, r.body.assignedToName], [409, 'claimed', 'Amina'], decision);
    }
    assert.deepEqual([t.decisions.length, await t.actions()], [0, []]);
    await t.set('claim_expires_at = ?', iso(-1));
    assert.equal((await t.bilal(DECIDE, { decision: 'approve' })).status, 200);
  });

  it('is refused on a decided review, and on an appeal of the reviewer\'s own rejection', async () => {
    const t = setup();
    t.insert('r1', { status: 'rejected', decision: 'reject', decided_by: 'rev2', decided_at: NOW });
    t.insert('a1', { status: 'appealed', appeal_of: 'r1' });
    const r = await t.amina(CLAIM, {});
    assert.deepEqual([r.status, r.body.code, r.body.decision, r.body.decidedByName], [409, 'already_decided', 'reject', 'Bilal']);
    assert.deepEqual([(await t.bilal('/api/review/a1/claim', {})).body.code, (await t.amina('/api/review/a1/claim', {})).status], ['different_reviewer', 200]);
  });
});

describe('a decision', () => {
  it('on a review that was decided says how, by whom and when', async () => {
    const t = setup();
    t.insert('r1');
    const done = await t.amina(DECIDE, { decision: 'reject', reasonCode: 'hate', version: 1 });
    assert.equal(done.body.result.review.version, 2);
    const late = await t.bilal(DECIDE, { decision: 'approve', version: 1 });
    assert.equal(late.status, 409);
    const { code, status, decision, decidedBy, decidedByName, decidedByNameAr, decidedAt, version } = late.body;
    assert.deepEqual({ code, status, decision, decidedBy, decidedByName, decidedByNameAr, decidedAt, version }, { code: 'already_decided', status: 'rejected', decision: 'reject', decidedBy: 'rev1', decidedByName: 'Amina', decidedByNameAr: 'أمينة', decidedAt: (await t.row()).decided_at, version: 2 });
    assert.equal(t.decisions.length, 1);
  });

  it('made on an old version is refused although the review is open again', async () => {
    const t = setup();
    t.insert('r1');
    await t.amina(DECIDE, { decision: 'reject', reasonCode: 'hate' });
    const undone = await t.amina(DECIDE, { decision: 'undo', version: 2 });
    assert.deepEqual([undone.status, undone.body.result.review.version, undone.body.result.review.status], [200, 3, 'in_review']);
    const stale = await t.bilal(DECIDE, { decision: 'approve', version: 1 });
    assert.deepEqual([stale.status, stale.body.code, stale.body.status, stale.body.decision, stale.body.version], [409, 'already_decided', 'in_review', null, 3]);
    assert.equal((await t.bilal(DECIDE, { decision: 'escalate', version: 1 })).body.code, 'already_decided');
    assert.equal((await t.bilal(DECIDE, { decision: 'approve', version: 3 })).status, 200);
  });

  it('counts a change by any writer, such as the processor or an older admin-api', async () => {
    const t = setup();
    t.insert('r1', { status: 'checking' });
    await t.set("status = 'in_review', checked_at = ?, updated_at = ?", NOW, NOW);
    assert.equal((await t.row()).version, 2);
    await t.set('updated_at = ?', NOW);
    assert.equal((await t.row()).version, 2);
  });

  it('without a version works as before; one that is not a version is a 400', async () => {
    const t = setup();
    t.insert('r1');
    for (const version of [0, -1, 1.5, '1', true]) assert.equal((await t.amina(DECIDE, { decision: 'approve', version })).status, 400, String(version));
    assert.equal((await t.amina(DECIDE, { decision: 'approve', version: null })).status, 200);
    assert.equal((await t.amina(DECIDE, { decision: 'undo' })).status, 200);
  });

  for (const version of [1, undefined]) {
    it(`two at once ${version ? 'on the same version' : 'without a version'}: one is sent to api-videos and recorded`, async () => {
      const t = setup();
      t.insert('r1');
      t.together(2);
      const answers = await Promise.all([t.amina(DECIDE, { decision: 'approve', version }), t.bilal(DECIDE, { decision: 'reject', reasonCode: 'hate', version })]);
      assert.deepEqual(statuses(answers), [200, 409]);
      assert.ok(['claimed', 'already_decided'].includes(answers.find((a) => a.status === 409)!.body.code));
      const won = answers[0].status === 200 ? ['approve', 'rev1'] : ['reject', 'rev2'];
      assert.deepEqual(t.decisions.map((d) => [d.decision, d.reviewerId]), [won]);
      const row = await t.row();
      assert.deepEqual([row.decision, row.decided_by, row.deciding_id, await t.actions()], [...won, null, [`review_${won[0]} ${won[1]}`]]);
    });
  }

  it('while another is being applied: the second reviewer is told who is deciding, and cannot claim either', async () => {
    const t = setup();
    t.insert('r1');
    let second: any[] = [];
    t.state.during = async () => {
      t.state.during = async () => {};
      second = [await t.bilal(DECIDE, { decision: 'approve', version: 1 }), await t.bilal(CLAIM, {})];
    };
    assert.equal((await t.amina(DECIDE, { decision: 'approve', version: 1 })).status, 200);
    for (const r of second) assert.deepEqual([r.status, r.body.code, r.body.assignedToName, typeof r.body.claimExpiresAt], [409, 'claimed', 'Amina', 'string']);
    assert.equal(t.decisions.length, 1);
  });

  it('two undos at once: one goes on', async () => {
    const t = setup();
    t.insert('r1');
    await t.amina(DECIDE, { decision: 'approve' });
    t.together(2);
    const answers = await Promise.all([t.amina(DECIDE, { decision: 'undo' }), t.amina(DECIDE, { decision: 'undo' })]);
    assert.deepEqual(statuses(answers), [200, 409]);
    assert.deepEqual(t.decisions.map((d) => d.decision), ['approve', 'undo']);
  });

  it('that api-videos refuses, or that never came back, leaves the review free to decide', async () => {
    const t = setup();
    t.insert('r1');
    t.state.videosStatus = 500;
    assert.equal((await t.amina(DECIDE, { decision: 'approve', version: 1 })).status, 502);
    t.state.videosStatus = 200;
    assert.deepEqual([(await t.row()).deciding_id, (await t.row()).version], [null, 1]);
    await t.set('deciding_id = ?, deciding_by = ?, deciding_until = ?', 'x', 'rev2', iso(MINUTE));
    assert.equal((await t.amina(DECIDE, { decision: 'approve', version: 1 })).body.code, 'claimed');
    await t.set('deciding_until = ?', iso(-1));
    assert.equal((await t.amina(DECIDE, { decision: 'approve', version: 1 })).status, 200);
  });
});

describe('names on the rows', () => {
  it('the queue names the video, the channel and the people in both languages, with one lookup', async () => {
    const t = setup();
    t.insert('r1', { assigned_to: 'rev1', claim_expires_at: iso(MINUTE) });
    t.insert('r2', { subject_type: 'post', subject_id: 'ch1/p1', assigned_to: 'rev1', claim_expires_at: iso(-1), sla_due_at: iso(1) });
    t.insert('r3', { subject_type: 'avatar', subject_id: 'ch1', sla_due_at: iso(2) });
    t.insert('r4', { subject_type: 'audio_track', subject_id: 'v1:tabcdef1', sla_due_at: iso(3) });
    t.insert('r5', { subject_type: 'profile_picture', subject_id: 'u1', channel_id: null, sla_due_at: iso(4) });
    const { items } = (await t.amina('/api/review/queue')).body.result;
    assert.equal(t.lookups.length, 1);
    const [r1, r2] = items;
    const { title, title_en, title_ar, channel_name, channel_name_en, channel_name_ar, assigned_to, assigned_to_name, assigned_to_name_ar, assigned_to_me, version } = r1;
    assert.deepEqual({ title, title_en, title_ar, channel_name, channel_name_en, channel_name_ar, assigned_to, assigned_to_name, assigned_to_name_ar, assigned_to_me, version }, { title: 'Patience', title_en: 'Patience', title_ar: 'الصبر', channel_name: 'Good Channel', channel_name_en: null, channel_name_ar: 'قناة الخير', assigned_to: 'rev1', assigned_to_name: 'Amina', assigned_to_name_ar: 'أمينة', assigned_to_me: true, version: 1 });
    assert.deepEqual([r2.assigned_to, r2.claim_expires_at, r2.assigned_to_name, r2.assigned_to_me], [null, null, null, false], 'an expired claim is nobody\'s');
    assert.deepEqual(items.map((i: any) => i.title), ['Patience', 'A post', 'Good Channel', 'Patience', 'Creator']);
    for (const i of items) assert.deepEqual(Object.keys(i).filter((k) => k.startsWith('deciding')), []);
  });

  it('the review, its history and the answer to a decision carry them too', async () => {
    const t = setup();
    t.insert('r0', { status: 'rejected', decision: 'reject', decided_by: 'rev2', decided_at: NOW });
    t.insert('r1');
    const { review, history } = (await t.amina('/api/review/r1')).body.result;
    assert.deepEqual([review.title, review.version], ['Patience', 1]);
    assert.equal(history.find((h: any) => h.id === 'r0').decided_by_name, 'Bilal');
    const done = (await t.amina(DECIDE, { decision: 'approve' })).body.result.review;
    assert.deepEqual([done.title_ar, done.decided_by, done.decided_by_name, done.decision, done.status], ['الصبر', 'rev1', 'Amina', 'approve', 'approved']);
  });

  it('never carry an erased person\'s name, in any language', async () => {
    const t = setup();
    t.insert('r1', { status: 'approved', decision: 'approve', decided_at: NOW, decided_by: 'rev1' });
    await t.erase('rev1');
    const { items } = (await t.bilal('/api/review/queue?tab=history')).body.result;
    assert.deepEqual([items[0].title, items[0].decided_by_name, items[0].decided_by_name_en, items[0].decided_by_name_ar], ['Patience', null, null, null]);
  });

  it('opens without names when they cannot be read', async () => {
    const t = setup();
    t.insert('r1');
    t.state.namesDown = true;
    const r = await t.amina('/api/review/queue');
    assert.deepEqual([r.status, r.body.result.items[0].title, r.body.result.items[0].id], [200, null, 'r1']);
  });
});

describe('GET /api/me', () => {
  it('says who every staff role is and what they may do', async () => {
    const t = setup();
    const me = (await t.amina('/api/me')).body.result;
    assert.deepEqual(me, { userId: 'rev1', displayName: 'Amina', displayNameLocalized: { en: 'Amina', ar: 'أمينة' }, roles: ['content_reviewer'], permissions: ['review:decide'] });
    assert.deepEqual((await t.as('rev1', 'senior_reviewer')('/api/me')).body.result.permissions, ['review:decide', 'review:escalated']);
    const admin = (await t.as('rev9', 'admin')('/api/me')).body.result;
    assert.equal(admin.displayName, null);
    assert.ok(admin.permissions.includes('review:decide') && admin.permissions.includes('review_alerts:manage') && !admin.permissions.includes('review:escalated'));
  });

  it('refuses everyone else as not staff, and opens nothing more to reviewers', async () => {
    const t = setup();
    const r = await t.as('u1', 'user')('/api/me');
    assert.deepEqual([r.status, r.body.code], [403, 'staff_only']);
    assert.equal((await t.amina('/api/other')).status, 403);
    assert.equal((await t.amina('/api/me/other')).status, 403);
  });
});

it('the refusals have a message in both languages', async () => {
  const t = setup();
  t.insert('r1', { assigned_to: 'rev1', claim_expires_at: iso(MINUTE) });
  assert.match((await t.bilal(CLAIM, {}, { 'x-app-locale': 'ar' })).body.message, /مراجع آخر/);
  assert.match((await t.bilal(CLAIM, {})).body.message, /Another reviewer/);
});

describe('one\'s own item', () => {
  const REJECT = { decision: 'reject', reasonCode: 'other' };
  for (const roles of ['content_reviewer', 'senior_reviewer', 'moderator', 'admin']) {
    it(`${roles}: someone else takes it and decides it; handing it on is allowed`, async () => {
      const t = setup();
      t.insert('r1');
      const owner = t.as('u1', roles);
      for (const answer of [await owner(CLAIM, {}), await owner(DECIDE, { decision: 'approve' }), await owner(DECIDE, REJECT)]) {
        assert.deepEqual([answer.status, answer.body.code], [403, 'own_item']);
      }
      assert.deepEqual([(await t.row()).status, (await t.row()).assigned_to, t.decisions.length], ['in_review', null, 0]);
      assert.equal((await owner(DECIDE, { decision: 'escalate' })).status, 200);
      assert.equal((await t.as('rev1', 'senior_reviewer')(DECIDE, { decision: 'approve' })).status, 200);
    });
  }

  it('a super admin may, and the record says it was their own', async () => {
    const t = setup();
    t.insert('r1');
    const details = async () => JSON.parse((await t.real.prepare("SELECT details_json FROM moderation_actions WHERE action = 'review_approve'").first<any>())!.details_json);
    assert.equal((await t.as('u1', 'super_admin')(CLAIM, {})).status, 200);
    assert.equal((await t.as('u1', 'super_admin')(DECIDE, { decision: 'approve' })).status, 200);
    assert.equal((await details()).ownItem, true);
    const other = setup();
    other.insert('r1');
    await other.as('boss', 'super_admin')(DECIDE, { decision: 'approve' });
    assert.equal('ownItem' in JSON.parse((await other.real.prepare("SELECT details_json FROM moderation_actions WHERE action = 'review_approve'").first<any>())!.details_json), false);
  });

  it('a channel is trusted by someone else than its owner; a super admin may, recorded', async () => {
    const t = setup();
    t.env.channels.set('ch1', { id: 'ch1', userId: 'u1' });
    const trust = (user: string, roles: string) => t.as(user, roles)('/api/review/channels/ch1/trust', { trusted: true }, { method: 'PUT' });
    const mine = await trust('u1', 'admin');
    assert.deepEqual([mine.status, mine.body.code], [403, 'own_item']);
    assert.deepEqual(await t.actions(), []);
    assert.equal((await trust('boss', 'admin')).status, 200);
    assert.equal((await trust('u1', 'super_admin')).status, 200);
    const rows = (await t.real.prepare('SELECT actor_id, details_json FROM moderation_actions ORDER BY rowid').all<any>()).results!;
    assert.deepEqual(rows.map((r) => [r.actor_id, r.details_json]), [['boss', null], ['u1', '{"ownItem":true}']]);
  });
});
