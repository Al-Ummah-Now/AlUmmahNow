/**
 * /api/alert-recipients (#1433): one setting for the error, status, cost and contact recipients. Every
 * admin and super admin reads it (moderators don't); only super admins change it; each change is audited, validated (1–10 addresses, cost
 * 0–10), cached for the mail paths and copied to STATUS_DB for the status Worker.
 */
import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { ALERT_RECIPIENTS_SETTINGS_KEY, defaultAlertRecipients, isRecipientAddress, validateAlertRecipients } from '@al-ummah/shared-types';
import router from '../src/routers/alertRecipients.router';
import { alertRecipientsFor, clearAlertRecipientsCache, readAlertRecipientsState, staffAddressesAmong, writeAlertRecipients } from '../src/lib/alert-recipients';
import { contactInboxes, contactReplyTo } from '../src/lib/contact-inboxes';
import { sqliteD1 } from './d1-sqlite';

const SUPPORT = 'support@alummahnow.net';
const DEFAULT_ALERT_RECIPIENTS = defaultAlertRecipients(SUPPORT);

function setup(roles: string[], failStatus = false) {
  const status: { sql: string; args: unknown[] }[] = [];
  const flags = { statusFails: failStatus };
  const env = {
    REPORTS_DB: sqliteD1(),
    STATUS_DB: {
      prepare: (sql: string) => ({
        bind: (...args: unknown[]) => ({
          run: async () => {
            if (flags.statusFails) throw new Error('no such table: status_settings');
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
  return { env, req, put, audit, status, flags };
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

  it('moderators cannot read it (staff and operations addresses); answers are never cached', async () => {
    const mod = setup(['moderator']);
    for (const path of ['/api/alert-recipients', '/api/alert-recipients/history']) {
      const res = await mod.req(path);
      assert.equal(res.status, 403, path);
      assert.equal(res.headers.get('Cache-Control'), 'private, no-store');
    }
    const res = await setup(['admin']).req('/api/alert-recipients');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('Cache-Control'), 'private, no-store');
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
    assert.deepEqual(await alertRecipientsFor(env.REPORTS_DB as never, 'errors', SUPPORT), ['ops@example.org']);
    assert.deepEqual(await contactReplyTo(env.REPORTS_DB as never, SUPPORT), 'help@example.org');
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

  it('saves even when the STATUS_DB copy fails; saving the same list again retries the copy', async () => {
    const { put, status, flags, audit } = setup(['super_admin'], true);
    const first = (await (await put(NEXT)).json()) as any;
    assert.equal(first.changed, true);
    assert.equal(first.statusMirrored, false);
    assert.equal(status.length, 0);
    flags.statusFails = false;
    const again = (await (await put(NEXT)).json()) as any;
    assert.equal(again.changed, false);
    assert.equal(again.statusMirrored, true);
    assert.deepEqual(status[0]!.args.slice(0, 2), ['alert-recipients', JSON.stringify(['oncall@example.org'])]);
    assert.equal((await audit()).length, 1, 'the retry writes no audit row');
  });

  it('contact inbox mail skips admin accounts (they get the admin notification)', async () => {
    const { env, put } = setup(['super_admin']);
    await put(NEXT);
    assert.deepEqual(await contactInboxes(env.REPORTS_DB as never, SUPPORT), ['help@example.org', 'support@alummahnow.net']);
    await env.REPORTS_DB.prepare("INSERT INTO admin_staff (user_id, role, email, last_seen_at, created_at, updated_at) VALUES ('u1', 'admin', 'Help@example.org', '', '', '')").run();
    assert.deepEqual(await contactInboxes(env.REPORTS_DB as never, SUPPORT), ['support@alummahnow.net']);
  });

  it('only admin and super admin accounts count as staff (moderators get no error or cost mail)', async () => {
    const { env } = setup(['super_admin']);
    const db = env.REPORTS_DB;
    await db.prepare("INSERT INTO admin_staff (user_id, role, email, last_seen_at, created_at, updated_at) VALUES ('u1', 'admin', 'a@example.org', '', '', ''), ('u2', 'super_admin', 's@example.org', '', '', ''), ('u3', 'moderator', 'm@example.org', '', '', '')").run();
    assert.deepEqual((await staffAddressesAmong(db as never, ['a@example.org', 's@example.org', 'm@example.org'])).sort(), ['a@example.org', 's@example.org']);
  });
});

describe('alert recipients cache', () => {
  beforeEach(() => clearAlertRecipientsCache());

  it('no database: the defaults, never cached', async () => {
    assert.deepEqual(await alertRecipientsFor(undefined, 'contact', SUPPORT), DEFAULT_ALERT_RECIPIENTS.contact);
    const { env, put } = setup(['super_admin']);
    await put(NEXT);
    clearAlertRecipientsCache();
    await alertRecipientsFor(undefined, 'errors', SUPPORT);
    assert.deepEqual(await alertRecipientsFor(env.REPORTS_DB as never, 'errors', SUPPORT), ['ops@example.org']);
  });

  it('hands out copies: changing an answer never changes the cached setting', async () => {
    const { env, put } = setup(['super_admin']);
    await put(NEXT);
    const got = await alertRecipientsFor(env.REPORTS_DB as never, 'errors', SUPPORT);
    got.push('intruder@example.org');
    (await readAlertRecipientsState(env.REPORTS_DB as never, SUPPORT)).recipients.errors.push('other@example.org');
    assert.deepEqual(await alertRecipientsFor(env.REPORTS_DB as never, 'errors', SUPPORT), ['ops@example.org']);
  });

  it('a read that started before a save never caches its older answer', async () => {
    const { env } = setup(['super_admin']);
    const real = env.REPORTS_DB;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    // A database whose first read of the setting waits until the save is done
    let held = false;
    const slow = {
      ...real,
      prepare: (sql: string) => {
        const stmt = real.prepare(sql);
        if (held || !sql.startsWith('SELECT value')) return stmt;
        held = true;
        return { ...stmt, bind: (...args: unknown[]) => { const b = stmt.bind(...args); return { ...b, first: async <T>() => { const row = await b.first<T>(); await gate; return row; } }; } };
      },
    };
    const stale = readAlertRecipientsState(slow as never, SUPPORT, true);
    const value = validateAlertRecipients(NEXT);
    assert.ok(value.ok);
    await writeAlertRecipients({ REPORTS_DB: real as never }, value.ok ? value.value : (null as never), 'owner-1');
    release();
    assert.equal((await stale).saved, false, 'the slow read saw the old value');
    assert.deepEqual(await alertRecipientsFor(real as never, 'errors', SUPPORT), ['ops@example.org'], 'the cache keeps the newer write');
  });
});

describe('validateAlertRecipients', () => {
  it('lower-cases, de-duplicates and keeps the order', () => {
    const r = validateAlertRecipients({ ...DEFAULT_ALERT_RECIPIENTS, errors: [' B@x.org ', 'a@x.org', 'b@x.org'] });
    assert.ok(r.ok);
    assert.deepEqual(r.ok && r.value.errors, ['b@x.org', 'a@x.org']);
  });
});

describe('isRecipientAddress', () => {
  it('takes plain addresses', () => {
    for (const ok of ['ops@example.org', 'first.last+alerts@mail.example.co', `${'a'.repeat(64)}@example.org`]) assert.equal(isRecipientAddress(ok), true, ok);
  });
  it('refuses backslashes, unseen characters, bad dots and a long local part', () => {
    for (const bad of [
      'ops\\x@example.org',
      'ops@exam\\ple.org',
      'ops\u200b@example.org', // zero-width space
      '\u200fops@example.org', // right-to-left mark
      'ops@example.org\u202c', // pop directional formatting
      'ops\u061c@example.org', // Arabic letter mark
      'ops\u0007@example.org', // control character
      'ops@\ufeffexample.org', // byte order mark
      '.ops@example.org',
      'ops.@example.org',
      'o..ps@example.org',
      'ops@example..org',
      'ops@.example.org',
      `${'a'.repeat(65)}@example.org`,
      `ops@${'a'.repeat(250)}.org`,
      'not-an-address',
      42,
    ]) assert.equal(isRecipientAddress(bad), false, JSON.stringify(bad));
  });
});
