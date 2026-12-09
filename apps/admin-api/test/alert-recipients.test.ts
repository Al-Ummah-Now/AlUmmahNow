/**
 * /api/alert-recipients (#1433): one setting for the error, status, cost and contact recipients. Every
 * admin reads it; only super admins change it; each change is audited, validated (1–10 addresses, cost
 * 0–10), cached for the mail paths and copied to STATUS_DB for the status Worker.
 */
import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { ALERT_RECIPIENTS_SETTINGS_KEY, DEFAULT_ALERT_RECIPIENTS, validateAlertRecipients } from '@al-ummah/shared-types';
import router from '../src/routers/alertRecipients.router';
import { alertRecipientsFor, clearAlertRecipientsCache } from '../src/lib/alert-recipients';
import { contactInboxes, contactReplyTo } from '../src/lib/contact-inboxes';
import { sqliteD1 } from './d1-sqlite';

function setup(roles: string[], statusFails = false) {
  const status: { sql: string; args: unknown[] }[] = [];
  const env = {
    REPORTS_DB: sqliteD1(),
    STATUS_DB: {
      prepare: (sql: string) => ({
        bind: (...args: unknown[]) => ({
          run: async () => {
            if (statusFails) throw new Error('no such table: status_settings');
            status.push({ sql, args });
            return { success: true };
          },
        }),
      }),
    },
  };
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('auth' as never, { userId: 'owner-1', roles } as never);
    await next();
  });
  app.route('/api/alert-recipients', router);
  const req = (path: string, init?: RequestInit) => app.request(path, init, env as never);
  const put = (recipients: unknown) => req('/api/alert-recipients', { method: 'PUT', body: JSON.stringify({ recipients }), headers: { 'Content-Type': 'application/json' } });
  const audit = async () => ((await env.REPORTS_DB.prepare('SELECT key, old_value, new_value, actor_id FROM site_settings_log WHERE key = ?').bind(ALERT_RECIPIENTS_SETTINGS_KEY).all<any>()).results ?? []);
  return { env, req, put, audit, status };
}

const NEXT = { errors: ['Ops@Example.org', 'ops@example.org'], status: ['oncall@example.org'], cost: [], contact: ['help@example.org', 'support@alummahnow.net'] };

describe('/api/alert-recipients', () => {
  beforeEach(() => clearAlertRecipientsCache());

  it('reads the defaults (the support inbox) until a super admin saves', async () => {
    const { req } = setup(['admin']);
    const view = ((await (await req('/api/alert-recipients')).json()) as any).result;
    assert.deepEqual(view.recipients, DEFAULT_ALERT_RECIPIENTS);
    assert.equal(view.saved, false);
    assert.equal(view.canEdit, false);
    assert.deepEqual(view.limits.cost, { min: 0, max: 10 });
  });

  it('admins cannot change it; a super admin saves with an audit row and a STATUS_DB copy', async () => {
    const admin = setup(['admin']);
    assert.equal((await admin.put(NEXT)).status, 403);
    assert.deepEqual(await admin.audit(), []);

    const { env, put, audit, status } = setup(['super_admin']);
    const res = await put(NEXT);
    assert.equal(res.status, 200);
    const body = (await res.json()) as any;
    assert.equal(body.changed, true);
    assert.deepEqual(body.result.recipients.errors, ['ops@example.org']);
    const rows = await audit();
    assert.equal(rows.length, 1);
    assert.deepEqual(JSON.parse(rows[0].old_value), DEFAULT_ALERT_RECIPIENTS);
    assert.equal(rows[0].actor_id, 'owner-1');
    assert.deepEqual(status[0]!.args.slice(0, 2), ['alert-recipients', JSON.stringify(['oncall@example.org'])]);
    // The same value again: nothing written
    assert.equal(((await (await put(NEXT)).json()) as any).changed, false);
    assert.equal((await audit()).length, 1);
    // The mail paths read it (cached)
    assert.deepEqual(await alertRecipientsFor(env.REPORTS_DB as never, 'errors'), ['ops@example.org']);
    assert.deepEqual(await contactReplyTo(env.REPORTS_DB as never), 'help@example.org');
  });

  it('refuses bad addresses and counts outside the range; nothing is written', async () => {
    const { put, audit } = setup(['super_admin']);
    for (const bad of [
      { ...NEXT, errors: [] },
      { ...NEXT, status: ['not-an-address'] },
      { ...NEXT, contact: Array.from({ length: 11 }, (_, i) => `a${i}@example.org`) },
      { errors: NEXT.errors },
      null,
    ]) {
      const res = await put(bad);
      assert.equal(res.status, 400, JSON.stringify(bad));
      assert.equal(((await res.json()) as any).code, 'invalid_recipients');
    }
    assert.deepEqual(await audit(), []);
  });

  it('saves even when the STATUS_DB copy fails (logged, retried by the next save)', async () => {
    const { put } = setup(['super_admin'], true);
    assert.equal((await put(NEXT)).status, 200);
  });

  it('contact inbox mail skips admin accounts (they get the admin notification)', async () => {
    const { env, put } = setup(['super_admin']);
    await put(NEXT);
    assert.deepEqual(await contactInboxes(env.REPORTS_DB as never), ['help@example.org', 'support@alummahnow.net']);
    await env.REPORTS_DB.prepare("INSERT INTO admin_staff (user_id, role, email, last_seen_at, created_at, updated_at) VALUES ('u1', 'admin', 'Help@example.org', '', '', '')").run();
    assert.deepEqual(await contactInboxes(env.REPORTS_DB as never), ['support@alummahnow.net']);
  });
});

describe('validateAlertRecipients', () => {
  it('lower-cases, de-duplicates and keeps the order', () => {
    const r = validateAlertRecipients({ ...DEFAULT_ALERT_RECIPIENTS, errors: [' B@x.org ', 'a@x.org', 'b@x.org'] });
    assert.ok(r.ok);
    assert.deepEqual(r.ok && r.value.errors, ['b@x.org', 'a@x.org']);
  });
});
