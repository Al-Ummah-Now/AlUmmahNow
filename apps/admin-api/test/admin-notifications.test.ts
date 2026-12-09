import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import type { AdminBindings, AuthContext } from '../src/base/types';
import notifications from '../src/routers/admin-notifications.router';
import { addAdminNotifications, purgeAdminNotifications } from '../src/lib/admin-notifications';
import { sqliteD1 } from './d1-sqlite';
import { clearAlertRecipientsCache } from '../src/lib/alert-recipients';

async function setup() {
  const env = { REPORTS_DB: sqliteD1(), ENVIRONMENT: 'production' } as unknown as AdminBindings;
  // Platform settings → Alert recipients (#1433): the error alert address, one source (was ERRORS_ALERT_TO)
  clearAlertRecipientsCache();
  await env.REPORTS_DB.prepare("INSERT INTO site_settings (key, value, updated_by, updated_at) VALUES ('alert-recipients', ?, 'owner', '')")
    .bind(JSON.stringify({ errors: ['legacy@example.test'], status: ['support@alummahnow.net'], cost: [], contact: ['support@alummahnow.net'] })).run();
  await addAdminNotifications(env, [
    { key: 'cost-1', category: 'costs', href: '/costs' },
    { key: 'report-1', category: 'reports', href: '/moderation/reports/r1' },
    { key: 'approval-1', category: 'approvals', href: '/approvals/a1', recipient: 'alice' },
  ]);
  const app = new Hono<{ Bindings: AdminBindings; Variables: { auth: AuthContext } }>();
  app.use('*', (c, next) => {
    c.set('auth', {
      userId: c.req.header('x-user') ?? 'alice',
      roles: [c.req.header('x-role') ?? 'admin'],
      email: c.req.header('x-email'),
      payload: {},
    });
    return next();
  });
  app.route('/notifications', notifications);

  const request = (path = '', opts: { user?: string; role?: string; method?: string; email?: string; body?: unknown } = {}) =>
    app.request(`/notifications${path}`, {
      method: opts.method,
      headers: {
        'x-user': opts.user ?? 'alice',
        'x-role': opts.role ?? 'admin',
        'x-email': opts.email ?? '',
        'Content-Type': 'application/json',
      },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    }, env);
  const page = async (opts?: Parameters<typeof request>[1]) => (await (await request('', opts)).json()).result;
  return { env, request, page };
}

describe('admin notifications', () => {
  it('filters by role and recipient before listing, counting or marking read', async () => {
    const { request, page } = await setup();
    assert.equal((await request('', { role: 'reviewer' })).status, 403);
    const admin = await page();
    assert.equal(admin.unread, 3);
    const moderator = await page({ user: 'bob', role: 'moderator' });
    assert.deepEqual(moderator.items.map(({ category }: { category: string }) => category), ['reports']);
    assert.equal(moderator.unread, 1);
    await request('/read', { user: 'bob', role: 'moderator', method: 'POST', body: { id: admin.items.find((item: { category: string }) => item.category === 'costs').id, read: true } });
    assert.equal((await page({ user: 'bob' })).unread, 2);
  });

  it('marks all read and then reopens one item independently for each admin', async () => {
    const { request, page } = await setup();
    const [{ id }] = (await page()).items;
    assert.equal((await request('/read', { method: 'POST', body: { all: true, read: true } })).status, 200);
    assert.equal((await page()).unread, 0);
    assert.equal((await page({ user: 'bob' })).unread, 2);
    await request('/read', { method: 'POST', body: { id, read: false } });
    assert.equal((await page()).unread, 1);
    assert.equal((await request('/read', { method: 'POST', body: { all: true, read: false } })).status, 400);
  });

  it('keeps an existing mailbox opt-in until the individual overrides it', async () => {
    const { request, page } = await setup();
    assert.equal((await page()).email.errors, false);
    assert.equal((await page({ email: 'legacy@example.test' })).email.errors, true);
    assert.equal((await request('/email', { method: 'PUT', body: { category: 'errors', enabled: false, locale: 'ar' } })).status, 200);
    assert.equal((await page({ email: 'legacy@example.test' })).email.errors, false);
    assert.equal((await request('/email', { role: 'moderator', method: 'PUT', body: { category: 'errors', enabled: true, locale: 'en' } })).status, 400);
  });

  it('a staff address on the cost or contact recipients list gets that email until the admin says otherwise (#1433)', async () => {
    const { env, request, page } = await setup();
    assert.equal((await page({ email: 'ops@example.test' })).email.costs, false);
    await env.REPORTS_DB.prepare("UPDATE site_settings SET value = ? WHERE key = 'alert-recipients'")
      .bind(JSON.stringify({ errors: ['legacy@example.test'], status: ['support@alummahnow.net'], cost: ['ops@example.test'], contact: ['ops@example.test'] })).run();
    clearAlertRecipientsCache();
    const listed = (await page({ email: 'OPS@example.test' })).email;
    assert.equal(listed.costs, true);
    assert.equal(listed.contact, true);
    assert.equal((await request('/email', { method: 'PUT', body: { category: 'costs', enabled: false, locale: 'en' } })).status, 200);
    assert.equal((await page({ email: 'ops@example.test' })).email.costs, false);
  });

  it('expires rows and their read state and excludes child safety from report notifications', async () => {
    const { env, request, page } = await setup();
    await addAdminNotifications(env, [{ key: 'old', category: 'reports', href: '/moderation' }], new Date('2000-01-01'));
    await env.REPORTS_DB.prepare("INSERT INTO reports (id, entity_type, entity_id, reporter_id, reason) VALUES ('safety', 'video', 'v', 'u', 'child_safety')").run();
    assert.equal((await page()).items.length, 3);
    await request('/read', { method: 'POST', body: { all: true, read: true } });
    await purgeAdminNotifications(env, Date.now() + 91 * 86_400_000);
    assert.equal(await env.REPORTS_DB.prepare('SELECT 1 FROM admin_notification_state LIMIT 1').first(), null);
    assert.equal((await page()).unread, 0);
  });
});

it('groups enabled categories into one hourly email and keeps legacy error routing scoped to staff', async () => {
  const { env, request } = await setup();
  const { sendHourlyAdminNotifications } = await import('../src/lib/admin-notification-email');
  const tick = Date.parse('2026-12-05T12:00:00Z');
  const created = new Date(tick - 3_000);
  await env.REPORTS_DB.prepare("INSERT INTO admin_staff (user_id, role, email, last_seen_at, created_at, updated_at) VALUES ('alice', 'admin', 'legacy@example.test', '', '', ''), ('bob', 'moderator', 'bob@example.test', '', '', '')").run();
  await request('/email', { method: 'PUT', body: { category: 'costs', enabled: true, locale: 'ar' } });
  await addAdminNotifications(env, [
    { key: 'old-cost', category: 'costs', href: '/costs' },
    { key: 'old-error', category: 'errors', href: '/errors/old' },
    { key: 'other-approval', category: 'approvals', href: '/approvals/other', recipient: 'bob', legacyEmail: false },
  ], created);
  const real = globalThis.fetch;
  const calls: { key: string | null; body: { to: string[]; html: string } }[] = [];
  globalThis.fetch = (async (_url, init) => {
    calls.push({ key: new Headers(init?.headers).get('idempotency-key'), body: JSON.parse(String(init?.body)) });
    return new Response('{"id":"test"}');
  }) as typeof fetch;
  try {
    await sendHourlyAdminNotifications({ ...env, RESEND_API_KEY: 'test' }, tick);
  } finally {
    globalThis.fetch = real;
  }
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].body.to, ['legacy@example.test']);
  assert.match(calls[0].body.html, /تنبيهات التكاليف/);
  assert.match(calls[0].body.html, /الأخطاء/);
  assert.equal(calls[0].key, `admin-notifications-${tick}-alice`);
});
