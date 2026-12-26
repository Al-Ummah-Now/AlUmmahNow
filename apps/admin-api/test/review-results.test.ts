/**
 * The results of the automatic checks as the admin shows them (docs/specs/VIDEO-REVIEW.md §6), on the real reports
 * schema: what passed by itself, the orders of the queue and their cursors, what the check did today and what it cost,
 * and the two checks of one video. Whatever is under a takedown or with the senior reviewers stays out of all of it.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { REVIEW_HOLD_ORDER, REVIEW_QUEUE_SORTS, REVIEW_QUEUE_TABS, REVIEW_STATUS_ORDER, clearVideoReviewSettingsCache, reviewSortsOf } from '@al-ummah/shared-types';
import reviewRouter from '../src/routers/review.router';
import { checksToday } from '../src/lib/review/queue';
import { adminMiddleware } from '../src/middleware/auth';
import { sqliteD1 } from './d1-sqlite';
import { MemoryR2 } from './r2-fake';

type Json = any;
const DAY = new Date().toISOString().slice(0, 10);
const at = (time: string, day = DAY) => `${day}T${time}:00.000Z`;

function setup(allowed = 'true') {
  clearVideoReviewSettingsCache();
  const db = sqliteD1();
  const env = {
    REPORTS_DB: db,
    global_settings: new MemoryR2(),
    videos: new MemoryR2(),
    VIDEOS: {
      fetch: async (_url: RequestInfo, init?: RequestInit) => {
        const asked = JSON.parse(String(init?.body));
        return Response.json({
          success: true,
          result: {
            items: asked.items.map((i: Json) => ({ ...i, found: true, title: `Title of ${i.id}`, parentId: null, channelId: null, channelName: null, ownerId: null, isHidden: null, isDeleted: null })),
            users: asked.users.map((id: string) => ({ id, found: true, displayName: 'Maryam Moderator', userName: null, email: null, isBanned: false })),
          },
        });
      },
    },
    INTERNAL_API_KEY: 'k',
    VIDEO_REVIEW_ALLOWED: allowed,
  };
  const insert = async (id: string, extra: Record<string, unknown> = {}) => {
    const row: Record<string, unknown> = { id, subject_type: 'video', subject_id: id, channel_id: 'ch1', owner_id: 'u1', status: 'in_review', mode: 'enforce', timing: 'pre', trigger: 'upload', created_at: at('01:00'), updated_at: at('01:00'), nsfw: 0, escalate: 0, ...extra };
    const cols = Object.keys(row);
    await db.prepare(`INSERT INTO content_reviews (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).bind(...Object.values(row)).run();
  };
  const passed = (id: string, checkedAt: string, extra: Record<string, unknown> = {}) => insert(id, { status: 'approved', route: 'approve', checked_at: checkedAt, ...extra });
  const signal = async (id: string, extra: Record<string, unknown> = {}) => {
    const row: Record<string, unknown> = { id, subject_type: 'video', subject_id: 'v1', surface: 'video_metadata', decision: 'none', review_status: 'n/a', created_at: at('02:00'), ...extra };
    const cols = Object.keys(row);
    await db.prepare(`INSERT INTO moderation_signals (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).bind(...Object.values(row)).run();
  };
  const takedown = (type: string, itemId: string) =>
    db.prepare("INSERT INTO csam_cases (id, matched_url, url_key, source, status, detected_at, created_by, created_at, updated_at, item_type, item_id) VALUES (?, 'u', ?, 'paste', 'contained', 'x', 'a', 'x', 'x', ?, ?)").bind(`case-${itemId}`, `k-${itemId}`, type, itemId).run();
  const config = (key: string, value: unknown) => db.prepare("INSERT OR REPLACE INTO moderation_config (key, value, updated_by, updated_at) VALUES (?, ?, 'a', 'x')").bind(key, JSON.stringify(value)).run();
  const mode = async (value: string) => assert.equal((await call('PUT', '/api/review/settings', 'super_admin', { mode: value, confirmNotReady: true })).status, 200);
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('auth' as never, { userId: 'rev1', roles: (c.req.header('x-test-roles') ?? 'content_reviewer').split(','), payload: {} } as never);
    await next();
  });
  app.use('/api/*', adminMiddleware as never);
  app.route('/api/review', reviewRouter as never);
  const call = async (method: string, path: string, roles = 'content_reviewer', body?: unknown) => {
    const res = await app.request(path, { method, headers: { 'content-type': 'application/json', 'x-test-roles': roles }, ...(body ? { body: JSON.stringify(body) } : {}) }, env as never);
    return { status: res.status, body: (await res.json().catch(() => null)) as Json };
  };
  const ids = async (query: string, roles?: string): Promise<string[]> => (await call('GET', `/api/review/queue?${query}`, roles)).body.result.items.map((r: Json) => r.id);
  return { db, env, insert, passed, signal, takedown, config, mode, call, ids };
}

describe('passed automatically', () => {
  it('lists what the check let through by itself, newest check first; a person’s decision and a held video are not in it', async () => {
    const t = setup();
    await t.passed('p1', at('03:00'));
    await t.passed('p2', at('05:00'), { status: 'post_review', timing: 'post' });
    await t.passed('decided', at('04:00'), { decided_at: at('06:00'), decided_by: 'rev2', decision: 'approve' });
    await t.insert('held', { checked_at: at('04:00'), route: 'hold', hold_cause: 'nsfw', sla_due_at: at('04:00') });
    await t.insert('running', { status: 'checking' });
    const page = (await t.call('GET', '/api/review/queue?tab=passed')).body.result;
    assert.deepEqual(page.items.map((r: Json) => [r.id, r.title, r.checked_at, r.decided_at]), [['p2', 'Title of p2', at('05:00'), null], ['p1', 'Title of p1', at('03:00'), null]]);
    assert.equal(page.items.some((r: Json) => 'sort_0' in r), false, 'what the order needs is not part of a row');
    assert.deepEqual(await t.ids('tab=history'), ['decided']);
  });

  it('reads them from the index, however many uploads there are', async () => {
    const t = setup();
    // The queries the server really makes
    const asked: Array<{ sql: string; args: unknown[] }> = [];
    const prepare = t.db.prepare.bind(t.db);
    t.env.REPORTS_DB = {
      prepare: (sql: string) => {
        const statement = prepare(sql);
        const bind = statement.bind.bind(statement);
        const entry = { sql, args: [] as unknown[] };
        asked.push(entry);
        return Object.assign(statement, { bind: (...args: unknown[]) => { entry.args = args; return bind(...args); } });
      },
      batch: t.db.batch.bind(t.db),
    } as never;
    const plan = async (part: string) => {
      const query = asked.find((q) => q.sql.includes(part));
      assert.ok(query, part);
      return ((await prepare(`EXPLAIN QUERY PLAN ${query.sql}`).bind(...query.args).all<{ detail: string }>()).results ?? []).map((p) => p.detail).join(' | ');
    };
    for (const sort of ['newest', 'oldest']) {
      asked.length = 0;
      await t.ids(`tab=passed&sort=${sort}`);
      const list = await plan('ORDER BY checked_at');
      assert.match(list, /idx_content_reviews_checked/);
      assert.doesNotMatch(list, /TEMP B-TREE FOR ORDER BY/, 'read in order, not sorted');
    }
    asked.length = 0;
    await checksToday(t.env.REPORTS_DB as never, { id: 'x', roles: ['content_reviewer'] });
    assert.ok(asked.length > 0);
    for (const { sql } of asked) assert.match(await plan(sql), /idx_content_reviews_checked/);
  });
});

describe('orders and cursors', () => {
  async function filled() {
    const t = setup();
    const causes = [...REVIEW_HOLD_ORDER, null];
    for (let i = 0; i < 9; i++) {
      // Pairs share their dates: only the id tells them apart
      const when = at(`0${1 + Math.floor(i / 2)}:00`);
      const cause = causes[i % causes.length];
      await t.insert(`a${i}`, { status: i % 3 === 0 ? 'appealed' : 'in_review', escalate: i % 4 === 1 ? 1 : 0, hold_cause: cause, created_at: when, sla_due_at: i === 8 ? null : at(`1${(i * 3) % 7}:00`) });
      await t.insert(`c${i}`, { status: 'checking', created_at: when });
      await t.passed(`p${i}`, when, { status: i % 2 ? 'approved' : 'post_review' });
      await t.insert(`h${i}`, { status: i % 2 ? 'approved' : 'rejected', hold_cause: cause, checked_at: when, sla_due_at: i === 8 ? null : at('01:00'), decided_at: at(`0${2 + (i % 4)}:00`), decided_by: 'rev2' });
      await t.insert(`s${i}`, { status: 'shadow', route: i % 2 ? 'approve' : 'hold', hold_cause: cause, created_at: when, checked_at: when });
    }
    return t;
  }

  it('pages through every tab in every order it has without skipping or repeating a row', async () => {
    const t = await filled();
    for (const tab of REVIEW_QUEUE_TABS) {
      for (const sort of reviewSortsOf(tab)) {
        const whole = await t.ids(`tab=${tab}&sort=${sort}&limit=100`, 'super_admin');
        assert.equal(whole.length, 9, `${tab} ${sort}`);
        const paged: string[] = [];
        let cursor: string | null = null;
        do {
          const page: Json = (await t.call('GET', `/api/review/queue?tab=${tab}&sort=${sort}&limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, 'super_admin')).body.result;
          paged.push(...page.items.map((r: Json) => r.id));
          cursor = page.nextCursor;
        } while (cursor && paged.length < 30);
        assert.deepEqual(paged, whole, `${tab} ${sort}`);
      }
    }
  });

  it('orders by date, waiting time, status and reason, both ways', async () => {
    const t = await filled();
    const rows = async (tab: string, sort: string) => (await t.call('GET', `/api/review/queue?tab=${tab}&sort=${sort}&limit=100`, 'super_admin')).body.result.items as Json[];
    const check = (values: Array<number | string>, dir: 1 | -1, name: string) => assert.deepEqual(values, [...values].sort((a, b) => (a < b ? -dir : a > b ? dir : 0)), name);
    const date = { action_needed: 'created_at', checking: 'created_at', passed: 'checked_at', history: 'decided_at', shadow: 'created_at' } as const;
    const reason = (r: Json) => REVIEW_HOLD_ORDER.indexOf(r.hold_cause);
    for (const tab of REVIEW_QUEUE_TABS) {
      check((await rows(tab, 'oldest')).map((r) => r[date[tab]]), 1, `${tab} oldest`);
      check((await rows(tab, 'newest')).map((r) => r[date[tab]]), -1, `${tab} newest`);
      check((await rows(tab, 'status_asc')).map((r) => REVIEW_STATUS_ORDER.indexOf(r.status)), 1, `${tab} status`);
      check((await rows(tab, 'status_desc')).map((r) => REVIEW_STATUS_ORDER.indexOf(r.status)), -1, `${tab} status back`);
      for (const [sort, dir] of [['reason_asc', 1], ['reason_desc', -1]] as const) {
        const list = await rows(tab, sort);
        const known = list.filter((r) => r.hold_cause);
        check(known.map(reason), dir, `${tab} ${sort}`);
        assert.ok(list.slice(known.length).every((r) => !r.hold_cause), `${tab} ${sort}: nothing held it, last`);
      }
    }
    const since = (r: Json) => r.sla_due_at ?? r.created_at;
    check((await rows('action_needed', 'longest_wait')).map(since), 1, 'waiting longest');
    check((await rows('action_needed', 'shortest_wait')).map(since), -1, 'waiting shortest');
    const waited = (r: Json) => (r.sla_due_at ? Date.parse(r.decided_at) - Date.parse(r.sla_due_at) : 0);
    check((await rows('history', 'longest_wait')).map(waited), -1, 'waited longest');
    check((await rows('history', 'shortest_wait')).map(waited), 1, 'waited shortest');
  });

  it('opens on the most urgent, then the longest wait; the other tabs on the newest', async () => {
    const t = await filled();
    const rows = (await t.call('GET', '/api/review/queue?limit=100', 'senior_reviewer')).body.result;
    assert.equal(rows.sort, 'urgent');
    assert.deepEqual(rows.items.map((r: Json) => r.escalate), [1, 1, 0, 0, 0, 0, 0, 0, 0]);
    const calm = rows.items.slice(2).map((r: Json) => r.sla_due_at ?? r.created_at);
    assert.deepEqual(calm, [...calm].sort());
    for (const tab of ['checking', 'passed', 'history', 'shadow']) assert.equal((await t.call('GET', `/api/review/queue?tab=${tab}`)).body.result.sort, 'newest');
  });

  it('a cursor of another order or tab, or a broken one, starts at the first page; an unknown order is refused', async () => {
    const t = await filled();
    const { nextCursor } = (await t.call('GET', '/api/review/queue?tab=history&sort=newest&limit=2')).body.result;
    const first = await t.ids('tab=history&sort=status_asc&limit=2');
    assert.deepEqual(await t.ids(`tab=history&sort=status_asc&limit=2&cursor=${nextCursor}`), first);
    assert.deepEqual(await t.ids(`tab=passed&limit=2&cursor=${nextCursor}`), await t.ids('tab=passed&limit=2'));
    for (const broken of ['zz', btoa('["2026","r1"]'), btoa('["history","newest",{},"h1"]')]) assert.deepEqual(await t.ids(`tab=history&limit=2&cursor=${encodeURIComponent(broken)}`), await t.ids('tab=history&limit=2'));
    assert.equal((await t.call('GET', '/api/review/queue?sort=created_at')).status, 400);
    assert.equal((await t.call('GET', '/api/review/queue?tab=passed&sort=longest_wait')).body.result.sort, 'newest', 'nothing in it waits');
    assert.ok(REVIEW_QUEUE_SORTS.length > 0);
  });
});

describe('what the check did today', () => {
  it('counts the checks that ended in the UTC day by how they ended, and says when the day starts again', async () => {
    const t = setup();
    const now = new Date(`${DAY}T12:00:00.000Z`);
    const yesterday = new Date(now.getTime() - 86_400_000).toISOString().slice(0, 10);
    await t.passed('p1', at('00:00'));
    await t.passed('p2', at('03:00'), { decided_at: at('04:00'), status: 'rejected' });
    await t.passed('pic', at('03:00'), { subject_type: 'avatar', subject_id: 'ch1' });
    await t.insert('h1', { route: 'hold', hold_cause: 'nsfw', checked_at: at('05:00') });
    await t.insert('f1', { route: 'hold', hold_cause: 'check_failed', checked_at: at('06:00'), partial: 1 });
    await t.insert('f2', { route: 'hold', hold_cause: 'budget', checked_at: at('07:00') });
    await t.insert('running', { status: 'checking' });
    await t.passed('before', at('23:59', yesterday));
    const got = await checksToday(t.db as never, { id: 'x', roles: ['super_admin'] }, now);
    assert.deepEqual(got, { day: DAY, resetsAt: new Date(Date.parse(`${DAY}T00:00:00Z`) + 86_400_000).toISOString(), checked: 6, videos: 5, passed: 3, held: 1, failed: 2, lastCheckedAt: at('07:00') });
    assert.equal(got.passed + got.held + got.failed, got.checked);
  });

  it('the stats carry what the checks cost today, whether they are on, and the text checks’ own state', async () => {
    const t = setup();
    const off = (await t.call('GET', '/api/review/stats')).body.result;
    assert.deepEqual([off.mode, off.allowedHere, off.textChecks, off.today.checked, off.today.lastCheckedAt, off.todayCostUsd], ['off', true, 'off', 0, null, 0]);
    await t.mode('shadow');
    await t.config('enabled', true);
    // As the processor writes them: one row per model of the day, whatever the check came to
    const usage = (model: string, usd: number, day = DAY, feature = 'video_review') => t.db.prepare('INSERT INTO ai_usage_daily (day, model, feature, calls, input_tokens, output_tokens, neurons, usd) VALUES (?, ?, ?, 1, 1, 1, 1, ?)').bind(day, model, feature, usd).run();
    await usage('frames', 0.0021);
    await usage('text', 0.0004);
    await usage('text', 9, '2020-01-01');
    await usage('text', 5, DAY, 'moderation');
    const on = (await t.call('GET', '/api/review/stats')).body.result;
    assert.deepEqual([on.mode, on.textChecks], ['shadow', 'recording']);
    assert.ok(Math.abs(on.todayCostUsd - 0.0025) < 1e-9, String(on.todayCostUsd));
  });

  it('where checks never run, they are off whatever is stored', async () => {
    const t = setup('false');
    await t.mode('enforce');
    const got = (await t.call('GET', '/api/review/stats')).body.result;
    assert.deepEqual([got.mode, got.allowedHere], ['off', false]);
  });
});

describe('the two checks of one video', () => {
  const checks = async (t: ReturnType<typeof setup>, roles = 'moderator') => (await t.call('GET', '/api/review/video/v1', roles)).body.result;
  const states = async (t: ReturnType<typeof setup>, roles?: string) => {
    const r = await checks(t, roles);
    return [r.text.state, r.text.why, r.media.state, r.media.why];
  };

  it('not checked: the checks are off, or the video was there before them; each check on its own', async () => {
    const t = setup();
    assert.deepEqual(await states(t), ['not_checked', 'off', 'not_checked', 'off']);
    await t.config('enabled', true);
    assert.deepEqual(await states(t), ['not_checked', 'before', 'not_checked', 'off']);
    await t.mode('enforce');
    assert.deepEqual(await states(t), ['not_checked', 'before', 'not_checked', 'before']);
  });

  it('a title that passed says nothing about the picture and sound', async () => {
    const t = setup();
    await t.config('enabled', true);
    await t.signal('s1');
    assert.deepEqual(await states(t), ['passed', null, 'not_checked', 'off']);
    // Nor does a check of the new title by the review of uploads
    await t.insert('edit', { subject_id: 'v1', status: 'approved', route: 'approve', checked_at: at('08:00'), trigger: 'metadata_edit' });
    assert.deepEqual(await states(t), ['passed', null, 'not_checked', 'off']);
    // Held for its risk alone it leaves the video public; with a nudity hit it holds the video
    await t.db.prepare("UPDATE content_reviews SET status = 'in_review', route = 'hold', hold_cause = 'risk' WHERE id = 'edit'").run();
    assert.equal((await states(t))[2], 'not_checked');
    await t.db.prepare("UPDATE content_reviews SET hold_cause = 'nsfw' WHERE id = 'edit'").run();
    assert.equal((await states(t))[2], 'held');
  });

  it('flagged: with the reason, whether it waits, and who looked at it; a text checked in parts is as bad as its worst part', async () => {
    const t = setup();
    await t.signal('part1', { decision: 'flag', review_status: 'pending', top_category: 'spam', created_at: at('02:00') });
    await t.signal('part2', { created_at: at('02:01') });
    const waiting = (await checks(t)).text;
    assert.deepEqual([waiting.state, waiting.category, waiting.waiting, waiting.handled, waiting.signalId, waiting.by_name], ['flagged', 'spam', true, null, 'part1', null]);
    await t.db.prepare("UPDATE moderation_signals SET review_status = 'disagreed', handled_action = 'disagree', handled_by_id = 'u9', handled_at = ? WHERE id = 'part1'").bind(at('03:00')).run();
    const handled = (await checks(t)).text;
    assert.deepEqual([handled.state, handled.waiting, handled.handled, handled.by_name], ['flagged', false, 'disagree', 'Maryam Moderator']);
    await t.signal('later', { created_at: at('09:00') });
    assert.equal((await checks(t)).text.state, 'passed', 'the title was changed and checked again');
  });

  it('the newest text wins, also when it was written minutes after the one that was flagged', async () => {
    const t = setup();
    const answered = { decision: 'flag', review_status: 'agreed', top_category: 'spam', handled_action: 'agree', handled_by_id: 'u9', handled_at: at('02:03') };
    await t.signal('old1', { ...answered, text_at: at('02:00'), created_at: at('02:01') });
    await t.signal('old2', { text_at: at('02:00'), created_at: at('02:02') });
    assert.deepEqual([(await checks(t)).text.state, (await checks(t)).text.signalId], ['flagged', 'old1'], 'one text, two parts');
    await t.signal('fixed', { text_at: at('02:05'), created_at: at('02:06') });
    assert.deepEqual([(await checks(t)).text.state, (await checks(t)).text.handled, (await checks(t)).text.signalId], ['passed', null, 'fixed']);
    // A part of the old text that was checked again after a failure is still the old text
    await t.signal('old3', { ...answered, text_at: at('02:00'), created_at: at('02:08') });
    assert.equal((await checks(t)).text.state, 'passed');
    // Flagged and not looked at yet: it waits in the queue, whatever was checked since
    await t.db.prepare("UPDATE moderation_signals SET review_status = 'pending', handled_action = NULL, handled_at = NULL WHERE id = 'old1'").run();
    assert.deepEqual([(await checks(t)).text.state, (await checks(t)).text.waiting], ['flagged', true]);
  });

  it('a title the AI let through and a person marked: with the reason and the person, not as passed', async () => {
    const t = setup();
    await t.signal('part1', { text_at: at('02:00'), created_at: at('02:02') });
    const missed = { missed_category: 'spam', handled_action: 'missed', handled_by_id: 'u9', handled_at: at('03:00') };
    await t.signal('part2', { ...missed, text_at: at('02:00'), created_at: at('02:01') });
    const { text } = await checks(t);
    assert.deepEqual([text.state, text.category, text.waiting, text.handled, text.by_name, text.signalId], ['flagged', 'spam', false, 'missed', 'Maryam Moderator', 'part2']);
    await t.signal('later', { text_at: at('04:00'), created_at: at('04:01') });
    assert.equal((await checks(t)).text.state, 'passed');
  });

  it('a check that could not run says why', async () => {
    const t = setup();
    await t.signal('s1', { decision: 'skipped', skip_reason: 'budget' });
    assert.deepEqual((await states(t)).slice(0, 2), ['not_checked', 'budget']);
  });

  it('checking, passed, held, recorded, failed, approved and rejected', async () => {
    const cases: Array<[Record<string, unknown>, Json]> = [
      [{ status: 'checking' }, { state: 'checking', at: at('01:00') }],
      [{ status: 'shadow' }, { state: 'checking', at: at('01:00') }],
      [{ status: 'approved', route: 'approve', checked_at: at('02:00') }, { state: 'passed', at: at('02:00'), by_name: null }],
      [{ status: 'post_review', route: 'approve', checked_at: at('02:00') }, { state: 'passed' }],
      [{ status: 'shadow', route: 'approve', checked_at: at('02:00') }, { state: 'passed' }],
      [{ status: 'in_review', route: 'hold', hold_cause: 'nsfw', top_category: 'gore', checked_at: at('02:00') }, { state: 'held', holdCause: 'nsfw', categories: ['gore', 'hate'] }],
      [{ status: 'appealed', trigger: 'appeal', hold_cause: 'appeal', sla_due_at: at('03:00') }, { state: 'held', holdCause: 'appeal', at: at('03:00') }],
      [{ status: 'shadow', route: 'hold', hold_cause: 'risk', checked_at: at('02:00') }, { state: 'recorded', holdCause: 'risk' }],
      [{ status: 'in_review', route: 'hold', hold_cause: 'check_failed', partial: 1, checked_at: at('02:00') }, { state: 'failed', why: 'error' }],
      [{ status: 'in_review', route: 'hold', hold_cause: 'budget', checked_at: at('02:00') }, { state: 'failed', why: 'budget' }],
      [{ status: 'approved', route: 'hold', decided_at: at('04:00'), decided_by: 'u9', checked_at: at('02:00') }, { state: 'approved', at: at('04:00'), by_name: 'Maryam Moderator' }],
      [{ status: 'rejected', route: 'hold', decided_at: at('04:00'), decided_by: 'u9', reason_code: 'hate', checked_at: at('02:00') }, { state: 'rejected', reasonCode: 'hate', by_name: 'Maryam Moderator' }],
    ];
    for (const [row, want] of cases) {
      const t = setup();
      await t.insert('r1', { subject_id: 'v1', ...row });
      await t.db.prepare("INSERT INTO content_review_findings (id, review_id, source, category, score, model, created_at) VALUES ('f1', 'r1', 'frame', 'hate', 0.9, 'm', 'x')").run();
      const { media } = await checks(t);
      const got = Object.fromEntries(Object.keys(want).map((k) => [k, media[k]]));
      assert.deepEqual(got, want, JSON.stringify(row));
      assert.equal(media.reviewId, 'r1');
    }
  });

  it('is for moderators and admins; one with the seniors, or an appeal of one, says only that to the others', async () => {
    const t = setup();
    await t.insert('r1', { subject_id: 'v1', route: 'hold', hold_cause: 'escalation', escalate: 1, top_category: 'violent_extremism', checked_at: at('02:00') });
    for (const roles of ['user', 'content_reviewer', 'senior_reviewer']) assert.equal((await t.call('GET', '/api/review/video/v1', roles)).status, 403, roles);
    const moderator = await checks(t, 'admin');
    assert.equal(moderator.media.state, 'senior');
    assert.ok(!/r1|escalation|violent/.test(JSON.stringify(moderator)));
    assert.equal((await checks(t, 'moderator,senior_reviewer')).media.holdCause, 'escalation');
    // Its own row may say nothing of it
    await t.db.prepare("INSERT INTO content_review_findings (id, review_id, source, category, score, model, created_at) VALUES ('f1', 'r1', 'frame', 'minor_present', 0.9, 'm', 'x')").run();
    await t.insert('r2', { subject_id: 'v1', status: 'appealed', trigger: 'appeal', hold_cause: 'appeal', appeal_of: 'r1', created_at: at('05:00') });
    const appealed = await checks(t, 'admin');
    assert.equal(appealed.media.state, 'senior');
    assert.ok(!/r1|r2|minor/.test(JSON.stringify(appealed)));
    assert.deepEqual((await checks(t, 'moderator,senior_reviewer')).media.categories, ['minor_present']);
  });
});

describe('what is under a takedown', () => {
  it('is in no tab, order, count or video check of anyone but super admins', async () => {
    const t = setup();
    await t.takedown('video', 'v1');
    const row = { subject_id: 'v1', nsfw: 1, top_category: 'sexual' };
    await t.insert('held', { ...row, route: 'hold', hold_cause: 'nsfw', checked_at: at('02:00') });
    await t.insert('running', { ...row, status: 'checking' });
    await t.passed('through', at('03:00'), row);
    await t.insert('decided', { ...row, status: 'rejected', route: 'hold', checked_at: at('02:00'), decided_at: at('04:00'), decided_by: 'u9' });
    await t.insert('seen', { ...row, status: 'shadow', route: 'hold', checked_at: at('02:00') });
    await t.signal('s1', { decision: 'flag', review_status: 'pending', top_category: 'sexual' });
    for (const roles of ['content_reviewer', 'moderator', 'admin', 'senior_reviewer']) {
      for (const tab of REVIEW_QUEUE_TABS) for (const sort of reviewSortsOf(tab)) assert.deepEqual(await t.ids(`tab=${tab}&sort=${sort}`, roles), [], `${roles} ${tab} ${sort}`);
      const stats = (await t.call('GET', '/api/review/stats', roles)).body.result;
      assert.deepEqual([stats.open, stats.today.checked, stats.today.held, stats.today.lastCheckedAt, stats.shadow14d.checked], [{}, 0, 0, null, 0], roles);
    }
    // The same answer as for a video nobody knows: nothing says that there is a takedown
    for (const roles of ['moderator', 'admin', 'moderator,senior_reviewer']) {
      const [video, unknown] = [await t.call('GET', '/api/review/video/v1', roles), await t.call('GET', '/api/review/video/never-here', roles)];
      assert.deepEqual(video, unknown, roles);
      assert.deepEqual([video.status, video.body.result.text.state, video.body.result.media.state], [200, 'not_checked', 'not_checked']);
    }
    for (const [tab, id] of [['action_needed', 'held'], ['checking', 'running'], ['passed', 'through'], ['history', 'decided'], ['shadow', 'seen']]) assert.deepEqual(await t.ids(`tab=${tab}`, 'super_admin'), [id]);
    assert.equal((await t.call('GET', '/api/review/stats', 'super_admin')).body.result.today.checked, 4);
    assert.equal((await t.call('GET', '/api/review/video/v1', 'super_admin')).body.result.text.state, 'flagged');
  });

  it('nor do escalations count for those who are not senior', async () => {
    const t = setup();
    await t.insert('mine', { route: 'hold', hold_cause: 'risk', checked_at: at('02:00') });
    await t.insert('theirs', { route: 'hold', hold_cause: 'escalation', escalate: 1, checked_at: at('03:00') });
    const stats = async (roles: string) => (await t.call('GET', '/api/review/stats', roles)).body.result;
    const reviewer = await stats('content_reviewer');
    assert.deepEqual([reviewer.open.in_review, reviewer.today.held, reviewer.today.lastCheckedAt], [1, 1, at('02:00')]);
    const senior = await stats('senior_reviewer');
    assert.deepEqual([senior.open.in_review, senior.today.held, senior.today.lastCheckedAt], [2, 2, at('03:00')]);
  });
});
