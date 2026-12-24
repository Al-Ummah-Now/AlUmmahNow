/**
 * Admin app alerts (lib/admin-push-alerts.ts): opt-in per person and kind, only what is new, one an hour except about
 * the site, never twice, tried again when nothing got through, and never to someone who lost the role.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import type { AdminBindings, AuthContext } from '../src/base/types';
import { allowedPushAlerts, sendPushAlerts, setPushAlert } from '../src/lib/admin-push-alerts';
import { addAdminNotifications } from '../src/lib/admin-notifications';
import notifications from '../src/routers/admin-notifications.router';
import { sqliteD1 } from './d1-sqlite';

const NOW = Date.parse('2026-12-24T12:00:00Z');
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** Another worker's database, with its migrations (tests run from apps/admin-api). */
function otherD1(...dir: string[]) {
  const path = join(process.cwd(), '..', ...dir);
  const raw = new DatabaseSync(':memory:');
  for (const file of readdirSync(path).filter((f) => f.endsWith('.sql')).sort()) raw.exec(readFileSync(join(path, file), 'utf8'));
  const statement = (sql: string, args: never[] = []) => ({
    bind: (...next: never[]) => statement(sql, next),
    first: async () => raw.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: raw.prepare(sql).all(...args) }),
  });
  return { raw, db: { prepare: (sql: string) => statement(sql) } as unknown as D1Database };
}

type Answer = { status?: number; sent?: number; failed?: number };

function setup() {
  const status = otherD1('status', 'migrations');
  const search = otherD1('api-videos', 'migrations', 'search');
  const sent: { kind: string; userId: string }[] = [];
  const bodies: string[] = [];
  const state: { answer: Answer } = { answer: {} };
  const env = {
    REPORTS_DB: sqliteD1(), STATUS_DB: status.db, SEARCH_DB: search.db, INTERNAL_API_KEY: 'k', ENVIRONMENT: 'production',
    PROCESSOR: {
      fetch: async (url: string, init: RequestInit) => {
        assert.equal(url, 'https://processor.internal/internal/staff-alerts');
        assert.equal(new Headers(init.headers).get('x-api-key'), 'k');
        bodies.push(String(init.body));
        sent.push(JSON.parse(String(init.body)));
        const { status: code = 200, sent: ok = 1, failed = 0 } = state.answer;
        return Response.json({ devices: ok + failed, sent: ok, failed }, { status: code });
      },
    },
  } as unknown as AdminBindings;
  const sql = (text: string, ...args: unknown[]) => env.REPORTS_DB.prepare(text).bind(...args).run();
  const staff = (id: string, role: string, active = 1) =>
    sql("INSERT INTO admin_staff (user_id, role, email, active, last_seen_at, created_at, updated_at) VALUES (?, ?, ?, ?, '', '', '')", id, role, `${id}@example.test`, active);
  const report = (id: string, at: number, reason = 'spam') =>
    sql("INSERT INTO reports (id, entity_type, entity_id, reporter_id, reason, created_at) VALUES (?, 'comment', ?, 'someone', ?, ?)", id, `c-${id}`, reason, new Date(at).toISOString().slice(0, 19).replace('T', ' '));
  const site = (component: string, open: 0 | 1) =>
    status.raw.prepare(`INSERT INTO component_state (component, state, raw, since, checked_at, alert_open) VALUES (?, ?, 'major', '', '', ?)
      ON CONFLICT (component) DO UPDATE SET alert_open = excluded.alert_open`).run(component, open ? 'major' : 'operational', open);
  const approval = (id: string, user: string, at: string, domain = 'platform') => {
    search.raw.prepare(`INSERT INTO workflow_requests (id, action_type, domain, rule, target_kind, target_id, payload, diff, base_version, reason,
      proposed_by, proposed_at, expires_at, status, approvals_needed, updated_at) VALUES (?, 'features.set', ?, '{}', 'feature', ?, '{}', '{}', '0', 'r', 'x', ?, ?, 'pending', 1, ?)`).run(id, domain, id, at, at, at);
    search.raw.prepare('INSERT INTO workflow_inbox (user_id, request_id, created_at) VALUES (?, ?, ?)').run(user, id, at);
  };
  /** One check; the kinds it sent. */
  const tick = async (at: number) => {
    sent.length = 0;
    await sendPushAlerts(env, at);
    return sent.map(({ kind, userId }) => `${userId}:${kind}`);
  };
  return { env, sql, staff, report, site, approval, tick, state, bodies };
}

describe('Admin app alerts', () => {
  it('each role gets the alerts of the pages it has', () => {
    assert.deepEqual(allowedPushAlerts(['reviewer']), []);
    assert.deepEqual(allowedPushAlerts(['moderator']), ['review_waiting', 'review_decided', 'overdue_reports']);
    assert.deepEqual(allowedPushAlerts(['content_reviewer']), ['review_waiting', 'review_decided']);
    assert.deepEqual(allowedPushAlerts(['creator']), []);
    assert.deepEqual(allowedPushAlerts(['admin']), ['review_waiting', 'review_decided', 'overdue_reports', 'site_down', 'costs', 'approvals']);
  });

  it('nothing is sent until the person turns a kind on, and what was there before is not news', async () => {
    const t = setup();
    await t.staff('mod', 'moderator');
    await t.report('old', NOW - 30 * HOUR);
    assert.deepEqual(await t.tick(NOW), []);
    await setPushAlert(t.env, 'mod', 'overdue_reports', true, NOW);
    assert.deepEqual(await t.tick(NOW), []);
    // Came in 23 h 58 min ago: overdue at the next check, not now
    await t.report('new', NOW - 24 * HOUR + 2 * MINUTE);
    assert.deepEqual(await t.tick(NOW), []);
    assert.deepEqual(await t.tick(NOW + 5 * MINUTE), ['mod:overdue_reports']);
    assert.deepEqual(await t.tick(NOW + 10 * MINUTE), []);
  });

  it('a second overdue report within the hour waits, then both make one alert', async () => {
    const t = setup();
    await t.staff('mod', 'moderator');
    await setPushAlert(t.env, 'mod', 'overdue_reports', true, NOW);
    await t.report('a', NOW - 24 * HOUR);
    assert.deepEqual(await t.tick(NOW), ['mod:overdue_reports']);
    await t.report('b', NOW - 24 * HOUR + 5 * MINUTE);
    await t.report('c', NOW - 24 * HOUR + 20 * MINUTE);
    assert.deepEqual(await t.tick(NOW + 30 * MINUTE), []);
    // Off and on again does not make it sooner
    await setPushAlert(t.env, 'mod', 'overdue_reports', false);
    assert.deepEqual(await t.tick(NOW + 70 * MINUTE), []);
    await setPushAlert(t.env, 'mod', 'overdue_reports', true, NOW + 30 * MINUTE);
    await t.report('d', NOW - 24 * HOUR + 40 * MINUTE);
    assert.deepEqual(await t.tick(NOW + 45 * MINUTE), []);
    assert.deepEqual(await t.tick(NOW + 60 * MINUTE), ['mod:overdue_reports']);
    assert.deepEqual(await t.tick(NOW + 65 * MINUTE), []);
  });

  it('settled reports and child safety reports are never told', async () => {
    const t = setup();
    await t.staff('mod', 'moderator');
    await setPushAlert(t.env, 'mod', 'overdue_reports', true, NOW);
    await t.report('settled', NOW - 25 * HOUR);
    await t.sql("UPDATE reports SET status = 'resolved' WHERE id = 'settled'");
    await t.report('safety', NOW - 25 * HOUR, 'child_safety');
    assert.deepEqual(await t.tick(NOW), []);
  });

  it('every part of the site that goes down is told at once, and again if it goes down again', async () => {
    const t = setup();
    await t.staff('boss', 'admin');
    await setPushAlert(t.env, 'boss', 'site_down', true, NOW);
    t.site('web', 1);
    assert.deepEqual(await t.tick(NOW), ['boss:site_down']);
    assert.deepEqual(await t.tick(NOW + 5 * MINUTE), []);
    t.site('api', 1);
    assert.deepEqual(await t.tick(NOW + 10 * MINUTE), ['boss:site_down']);
    t.site('web', 0);
    assert.deepEqual(await t.tick(NOW + 15 * MINUTE), []);
    t.site('web', 1);
    assert.deepEqual(await t.tick(NOW + 20 * MINUTE), ['boss:site_down']);
  });

  it('costs: heading over budget, not a spike or a share of the budget', async () => {
    const t = setup();
    await t.staff('boss', 'admin');
    await setPushAlert(t.env, 'boss', 'costs', true, NOW);
    await addAdminNotifications(t.env, [
      { key: 'ops-cost:budget:2026-12:50', category: 'costs', href: '/costs' },
      { key: 'ops-cost:spike:production:total:2026-12-24', category: 'costs', href: '/costs' },
    ]);
    assert.deepEqual(await t.tick(NOW), []);
    await addAdminNotifications(t.env, [{ key: 'ops-cost:projected:2026-12', category: 'costs', href: '/costs' }]);
    assert.deepEqual(await t.tick(NOW), ['boss:costs']);
    assert.deepEqual(await t.tick(NOW + 2 * HOUR), []);
  });

  it('approvals: only the person asked, and never a request about money', async () => {
    const t = setup();
    await t.staff('a', 'admin');
    await t.staff('b', 'super_admin');
    await setPushAlert(t.env, 'a', 'approvals', true, NOW);
    await setPushAlert(t.env, 'b', 'approvals', true, NOW);
    t.approval('money', 'b', '2026-12-24T11:58:00.000Z', 'money');
    t.approval('one', 'a', '2026-12-24T11:59:00.000Z');
    assert.deepEqual(await t.tick(NOW), ['a:approvals']);
  });

  it('someone who lost the role or left the staff is not told; an erased account keeps no row', async () => {
    const t = setup();
    for (const id of ['demoted', 'gone', 'stays']) {
      await t.staff(id, 'admin');
      await setPushAlert(t.env, id, 'site_down', true, NOW);
    }
    await t.sql("UPDATE admin_staff SET role = 'moderator' WHERE user_id = 'demoted'");
    await t.sql("UPDATE admin_staff SET active = 0 WHERE user_id = 'gone'");
    t.site('web', 1);
    assert.deepEqual(await t.tick(NOW), ['stays:site_down']);
    await t.sql("DELETE FROM admin_staff WHERE user_id = 'gone'");
    assert.equal(await t.env.REPORTS_DB.prepare("SELECT 1 FROM admin_push_alerts WHERE user_id = 'gone'").first(), null);
  });

  it('two checks at once send one alert', async () => {
    const t = setup();
    await t.staff('boss', 'admin');
    await setPushAlert(t.env, 'boss', 'site_down', true, NOW);
    t.site('web', 1);
    await Promise.all([sendPushAlerts(t.env, NOW), sendPushAlerts(t.env, NOW)]);
    assert.equal(t.bodies.length, 1);
  });

  it('tries again when nothing got through, and not when a device took it or there is none', async () => {
    const t = setup();
    await t.staff('boss', 'admin');
    await setPushAlert(t.env, 'boss', 'site_down', true, NOW);
    t.site('web', 1);
    t.state.answer = { status: 503 };
    assert.equal((await t.tick(NOW)).length, 1);
    t.state.answer = { sent: 0, failed: 2 };
    assert.equal((await t.tick(NOW + 5 * MINUTE)).length, 1);
    t.state.answer = { sent: 1, failed: 1 };
    assert.equal((await t.tick(NOW + 10 * MINUTE)).length, 1);
    assert.equal((await t.tick(NOW + 15 * MINUTE)).length, 0);
    t.site('api', 1);
    t.state.answer = { sent: 0, failed: 0 };
    assert.equal((await t.tick(NOW + 20 * MINUTE)).length, 1);
    assert.equal((await t.tick(NOW + 25 * MINUTE)).length, 0);
  });

  it('one person whose check fails does not stop the others', async () => {
    const t = setup();
    await t.staff('a', 'admin');
    await setPushAlert(t.env, 'a', 'approvals', true, NOW);
    await setPushAlert(t.env, 'a', 'site_down', true, NOW);
    t.site('web', 1);
    (t.env as { SEARCH_DB: unknown }).SEARCH_DB = { prepare: () => { throw new Error('down'); } };
    assert.deepEqual(await t.tick(NOW), ['a:site_down']);
  });

  it('asks the processor with the kind and the person only', async () => {
    const t = setup();
    await t.staff('mod', 'moderator');
    await setPushAlert(t.env, 'mod', 'overdue_reports', true, NOW);
    await t.report('a', NOW - 25 * HOUR);
    await t.tick(NOW);
    assert.deepEqual(t.bodies.map((b) => JSON.parse(b)), [{ kind: 'overdue_reports', userId: 'mod' }]);
  });
});

describe('the switches', () => {
  const review = { review_waiting: false, review_decided: false };
  const app = new Hono<{ Bindings: AdminBindings; Variables: { auth: AuthContext } }>();
  app.use('*', (c, next) => {
    c.set('auth', { userId: 'u', roles: [c.req.header('x-role') ?? 'admin'], payload: {} } as AuthContext);
    return next();
  });
  app.route('/notifications', notifications);
  const push = async (env: AdminBindings, role: string) =>
    ((await (await app.request('/notifications', { headers: { 'x-role': role } }, env)).json()) as { result: { push: unknown } }).result.push;
  const put = (env: AdminBindings, role: string, body: unknown) =>
    app.request('/notifications/push', { method: 'PUT', headers: { 'x-role': role, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, env);

  it('lists the kinds the role allows, all off, and turns one on and off', async () => {
    const { env } = setup();
    assert.deepEqual(await push(env, 'moderator'), { ...review, overdue_reports: false });
    assert.deepEqual(await push(env, 'admin'), { ...review, overdue_reports: false, site_down: false, costs: false, approvals: false });
    assert.equal((await put(env, 'admin', { kind: 'costs', enabled: true })).status, 200);
    assert.deepEqual(await push(env, 'admin'), { ...review, overdue_reports: false, site_down: false, costs: true, approvals: false });
    assert.equal((await put(env, 'admin', { kind: 'costs', enabled: false })).status, 200);
    assert.deepEqual(await push(env, 'admin'), { ...review, overdue_reports: false, site_down: false, costs: false, approvals: false });
  });

  it('the two about the review queue are kept apart: the five minute check never sends them', async () => {
    const t = setup();
    await t.staff('u', 'moderator');
    assert.equal((await put(t.env, 'moderator', { kind: 'review_waiting', enabled: true })).status, 200);
    assert.deepEqual(await push(t.env, 'moderator'), { review_waiting: true, review_decided: false, overdue_reports: false });
    assert.deepEqual(await t.tick(NOW), []);
    // Off and on again keeps the hour of the last one
    await t.sql("UPDATE admin_review_push SET sent_at = 5 WHERE user_id = 'u'");
    await put(t.env, 'moderator', { kind: 'review_waiting', enabled: false });
    assert.deepEqual(await push(t.env, 'moderator'), { ...review, overdue_reports: false });
    await put(t.env, 'moderator', { kind: 'review_waiting', enabled: true });
    assert.deepEqual({ ...(await t.env.REPORTS_DB.prepare('SELECT enabled, sent_at FROM admin_review_push').first()) }, { enabled: 1, sent_at: 5 });
    await t.sql("DELETE FROM admin_staff WHERE user_id = 'u'");
    assert.equal(await t.env.REPORTS_DB.prepare('SELECT 1 FROM admin_review_push').first(), null);
  });

  it('refuses a kind the role does not allow, and an unknown one', async () => {
    const { env } = setup();
    assert.equal((await put(env, 'moderator', { kind: 'costs', enabled: true })).status, 400);
    assert.equal((await put(env, 'admin', { kind: 'gossip', enabled: true })).status, 400);
    assert.equal((await put(env, 'reviewer', { kind: 'overdue_reports', enabled: true })).status, 403);
  });
});
