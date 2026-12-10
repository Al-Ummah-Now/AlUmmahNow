/**
 * /api/retention (#1432): Platform settings → Retention. Every admin reads it; super admins
 * (ops:manage) change it, each change audited; out-of-range values are refused. Shortening is a
 * transition; every save copies the restore window to the status Worker's STATUS_DB.
 */
import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { clearRetentionCache, effectiveErrorDays, newDeletionDays, RETENTION_AUDIT_KEY, RETENTION_SETTINGS_KEY, STATUS_RETENTION_KEY } from '@al-ummah/shared-types';
import router from '../src/routers/retention.router';
import { isStaleActionVersion } from '../src/lib/errors-store';
import { INVITE_RETENTION_DAYS, toView } from '../src/lib/invites';
import { pruneDiagnosticBlobs } from '../src/lib/errors-retention';
import { sqliteD1 } from './d1-sqlite';

function bucket() {
  const store = new Map<string, string>();
  return {
    store,
    async get(key: string) {
      const v = store.get(key);
      return v === undefined ? null : { json: async () => JSON.parse(v) };
    },
    async put(key: string, value: string) {
      store.set(key, value);
    },
  };
}

function statusDb(opts: { down?: boolean } = {}) {
  const db = sqliteD1([]);
  return {
    db,
    ready: db.prepare('CREATE TABLE status_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)').run(),
    wrap: opts.down ? { prepare: () => ({ bind: () => ({ run: async () => { throw new Error('d1 down'); } }) }) } : db,
  };
}

function setup(roles: string[], opts: { settings?: ReturnType<typeof bucket> | { get(): Promise<never> }; statusDown?: boolean } = {}) {
  const settings = (opts.settings ?? bucket()) as ReturnType<typeof bucket>;
  const status = statusDb({ down: opts.statusDown });
  const env = { REPORTS_DB: sqliteD1(), global_settings: settings, STATUS_DB: status.wrap };
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('auth' as never, { userId: 'admin-1', roles } as never);
    await next();
  });
  app.route('/api/retention', router);
  const req = (path: string, init?: RequestInit) => app.request(path, init, env as never);
  const audit = async () => ((await env.REPORTS_DB.prepare('SELECT key, old_value, new_value, actor_id FROM site_settings_log').all<any>()).results ?? []).map((r: any) => ({ ...r }));
  const statusCopy = async () => {
    await status.ready;
    const row = await status.db.prepare('SELECT value FROM status_settings WHERE key = ?').bind(STATUS_RETENTION_KEY).first<{ value: string }>();
    return row ? JSON.parse(row.value) : null;
  };
  return { req, audit, settings, statusCopy, ready: status.ready, env };
}

const put = (json: unknown): RequestInit => ({ method: 'PUT', body: JSON.stringify(json), headers: { 'Content-Type': 'application/json' } });

describe('/api/retention (#1432)', () => {
  beforeEach(() => clearRetentionCache());

  it('nothing stored: the defaults (30 / 30), and only super admins may edit', async () => {
    for (const [role, canEdit] of [['super_admin', true], ['admin', false], ['moderator', false]] as const) {
      const got = (await (await setup([role]).req('/api/retention')).json()) as any;
      assert.equal(got.result.softDeleteDays, 30);
      assert.equal(got.result.errorDays, 30);
      assert.equal(got.result.isDefault, true);
      assert.deepEqual(got.result.range, { min: 7, max: 90 });
      assert.equal(got.result.canEdit, canEdit, role);
    }
  });

  it('an admin without ops:manage is refused and nothing is stored or audited', async () => {
    const { req, audit, settings } = setup(['admin']);
    assert.equal((await req('/api/retention', put({ softDeleteDays: 45, errorDays: 30 }))).status, 403);
    assert.equal(settings.store.size, 0);
    assert.deepEqual(await audit(), []);
  });

  it('out of range or not whole days: 400 with the field, nothing stored', async () => {
    const { req, audit, settings } = setup(['super_admin']);
    for (const [body, field] of [
      [{ softDeleteDays: 6, errorDays: 30 }, 'softDeleteDays'],
      [{ softDeleteDays: 91, errorDays: 30 }, 'softDeleteDays'],
      [{ softDeleteDays: 30, errorDays: 12.5 }, 'errorDays'],
      [{ softDeleteDays: 30 }, 'errorDays'],
    ] as const) {
      const res = await req('/api/retention', put(body));
      assert.equal(res.status, 400);
      assert.equal(((await res.json()) as any).field, field);
    }
    assert.equal(settings.store.size, 0);
    assert.deepEqual(await audit(), []);
  });

  it('a super admin change is stored, audited old → new, current at once, and listed in history', async () => {
    const { req, audit, settings, statusCopy, ready } = setup(['super_admin']);
    await ready;
    const res = (await (await req('/api/retention', put({ softDeleteDays: 60, errorDays: 14 }))).json()) as any;
    assert.equal(res.changed, true);
    assert.equal(res.statusMirrored, true);
    assert.equal(res.result.softDeleteDays, 60);
    assert.equal(res.result.isDefault, false);
    assert.equal(JSON.parse(settings.store.get(RETENTION_SETTINGS_KEY)!).updatedBy, 'admin-1');
    assert.equal(newDeletionDays(), 60);
    // 14 < 30: a transition, the 30 days apply until the old window has run out
    assert.equal(effectiveErrorDays(), 30);
    assert.equal(res.result.effectiveErrorDays, 30);
    assert.equal(res.result.errorOldWindow.days, 30);
    assert.deepEqual(await statusCopy(), { days: 60, promises: [] });
    assert.deepEqual(await audit(), [
      { key: RETENTION_AUDIT_KEY, old_value: '{"softDeleteDays":30,"errorDays":30}', new_value: '{"softDeleteDays":60,"errorDays":14}', actor_id: 'admin-1' },
    ]);
    const again = (await (await req('/api/retention', put({ softDeleteDays: 60, errorDays: 14 }))).json()) as any;
    assert.equal(again.changed, false);
    assert.equal((await audit()).length, 1);
    const history = (await (await req('/api/retention/history')).json()) as any;
    assert.equal(history.result.entries.length, 1);
    assert.equal(history.result.entries[0].newValue, '{"softDeleteDays":60,"errorDays":14}');
  });

  it('the latest save leads the history at once, with the same time as "Last changed" (#2437 frames)', async () => {
    const { req, ready } = setup(['super_admin']);
    await ready;
    await req('/api/retention', put({ softDeleteDays: 60, errorDays: 30 }));
    await req('/api/retention', put({ softDeleteDays: 45, errorDays: 21 }));
    const view = ((await (await req('/api/retention')).json()) as any).result;
    const entries = ((await (await req('/api/retention/history')).json()) as any).result.entries;
    assert.equal(entries.length, 2);
    assert.equal(entries[0].newValue, '{"softDeleteDays":45,"errorDays":21}');
    assert.equal(entries[0].oldValue, '{"softDeleteDays":60,"errorDays":30}');
    assert.equal(entries[0].createdAt, view.updatedAt);
    assert.equal(entries[0].actorId, view.updatedBy);
  });

  it('the setting reaches the code that used fixed 30 days: error retention and stale versions; invites stay at 30', async () => {
    const { req, settings } = setup(['super_admin']);
    // Stored without a transition (as if set long ago): the windows apply as they are
    settings.store.set(RETENTION_SETTINGS_KEY, JSON.stringify({ softDelete: { days: 7 }, errors: { days: 10 } }));
    assert.equal((await req('/api/retention')).status, 200);
    const view = toView({ id: 'i', deleted_at: '2026-12-01T00:00:00.000Z', purge_requested_at: null } as never);
    assert.equal(INVITE_RETENTION_DAYS, 30);
    assert.equal(view.purgeAfter, '2026-12-31T00:00:00.000Z', 'Auth deletes revoked invites after a fixed 30 days');
    const now = new Date('2026-12-20T00:00:00Z');
    assert.equal(isStaleActionVersion('2026-12-09T00:00:00Z', now), true, '11 days old with a 10-day retention');
    assert.equal(isStaleActionVersion('2026-12-11T00:00:00Z', now), false);
    clearRetentionCache();
    assert.equal(isStaleActionVersion('2026-12-09T00:00:00Z', now), false, 'the 30-day default again');
  });

  it('a revoked invite is due after Auth\'s fixed 30 days, whatever the restore window (7 or 60)', async () => {
    const { req, settings } = setup(['super_admin']);
    const { isDueRevokedInvite } = await import('../src/lib/invite-erase');
    const now = new Date('2026-12-20T00:00:00Z');
    const revoked = (daysAgo: number) =>
      ({ deleted_at: new Date(now.getTime() - daysAgo * 86_400_000).toISOString(), purge_requested_at: null, pending_op: null, delivery_status: null }) as never;
    for (const days of [7, 60]) {
      settings.store.set(RETENTION_SETTINGS_KEY, JSON.stringify({ softDelete: { days }, errors: { days: 30 } }));
      clearRetentionCache();
      assert.equal((await req('/api/retention')).status, 200);
      assert.equal(isDueRevokedInvite(revoked(29), now), false, `29 days, restore window ${days}`);
      assert.equal(isDueRevokedInvite(revoked(30), now), true, `30 days, restore window ${days}`);
    }
  });

  it('shortening keeps a promise for what was deleted before: it comes back, reaches the status copy, and GET is never cached', async () => {
    const { req, statusCopy, ready } = setup(['super_admin']);
    await ready;
    await req('/api/retention', put({ softDeleteDays: 60, errorDays: 30 }));
    const res = (await (await req('/api/retention', put({ softDeleteDays: 7, errorDays: 30 }))).json()) as any;
    assert.equal(res.result.softDeleteDays, 7);
    assert.equal(res.result.softDeleteKept.length, 1);
    assert.equal(res.result.softDeleteKept[0].days, 60);
    const until = Date.parse(res.result.softDeleteKept[0].until);
    assert.ok(Math.abs(until - (Date.now() + 60 * 86_400_000)) < 60_000);
    assert.equal(newDeletionDays(), 7, 'a deletion from now on is promised 7 days');
    const copy = await statusCopy();
    assert.equal(copy.days, 7);
    assert.deepEqual(copy.promises.map((p: { days: number }) => p.days), [60]);
    // GET shows the same, never cached (it reflects a save at once)
    const gotRes = await req('/api/retention');
    assert.equal(gotRes.headers.get('cache-control'), 'private, no-store');
    const got = (await gotRes.json()) as any;
    assert.equal(got.result.softDeleteKept[0].days, 60);
    // Lengthening applies at once, to everything
    const longer = (await (await req('/api/retention', put({ softDeleteDays: 90, errorDays: 30 }))).json()) as any;
    assert.equal(longer.result.softDeleteDays, 90);
    assert.deepEqual(longer.result.softDeleteKept, []);
    assert.deepEqual(await statusCopy(), { days: 90, promises: [] });
  });

  it('settings that cannot be read: 503 service_unavailable for GET and PUT, nothing written or audited', async () => {
    const broken = { get: async () => { throw new Error('r2 down'); }, put: async () => { throw new Error('must not write'); } };
    const { req, audit } = setup(['super_admin'], { settings: broken as never });
    for (const res of [await req('/api/retention'), await req('/api/retention', put({ softDeleteDays: 7, errorDays: 30 }))]) {
      assert.equal(res.status, 503);
      assert.equal(((await res.json()) as any).code, 'service_unavailable');
    }
    assert.deepEqual(await audit(), []);
  });

  it('a failed R2 write keeps the audit row, marked failed', async () => {
    const settings = bucket();
    settings.put = async () => { throw new Error('r2 write failed'); };
    const { req, audit } = setup(['super_admin'], { settings });
    assert.equal((await req('/api/retention', put({ softDeleteDays: 45, errorDays: 30 }))).status, 500);
    const rows = await audit();
    assert.equal(rows.length, 1);
    assert.equal(JSON.parse(rows[0].new_value).failed, true);
  });

  it('the status copy failing does not fail the save; an unchanged save retries it', async () => {
    const down = setup(['super_admin'], { statusDown: true });
    const res = (await (await down.req('/api/retention', put({ softDeleteDays: 45, errorDays: 30 }))).json()) as any;
    assert.equal(res.changed, true);
    assert.equal(res.statusMirrored, false);
    assert.equal(res.result.statusMirrored, false);

    const up = setup(['super_admin']);
    await up.ready;
    up.settings.store.set(RETENTION_SETTINGS_KEY, JSON.stringify({ softDelete: { days: 45 }, errors: { days: 30 } }));
    const again = (await (await up.req('/api/retention', put({ softDeleteDays: 45, errorDays: 30 }))).json()) as any;
    assert.equal(again.changed, false);
    assert.equal(again.statusMirrored, true);
    assert.equal((await up.statusCopy()).days, 45);
    assert.deepEqual(await up.audit(), [], 'no change, no audit row');
  });
});

describe('diagnostic bundles with a short error retention (#1432)', () => {
  it('deletes the R2 bundles older than the window, then their rows', async () => {
    const db = sqliteD1();
    for (const [ref, at] of [['old1', '2026-12-01T00:00:00Z'], ['old2', '2026-12-05T00:00:00Z'], ['new', '2026-12-18T00:00:00Z']]) {
      await db
        .prepare('INSERT INTO error_diagnostics (ref, app, environment, r2_key, size_bytes, stored_bytes, created_at) VALUES (?, ?, ?, ?, 1, 1, ?)')
        .bind(ref, 'web', 'qa', `diag/${ref}`, at)
        .run();
    }
    const deleted: string[] = [];
    const n = await pruneDiagnosticBlobs(db as never, { delete: async (keys) => void deleted.push(...([] as string[]).concat(keys)) }, '2026-12-10T00:00:00Z');
    assert.equal(n, 2);
    assert.deepEqual(deleted.sort(), ['diag/old1', 'diag/old2']);
    const left = (await db.prepare('SELECT ref FROM error_diagnostics').all<{ ref: string }>()).results.map((r) => r.ref);
    assert.deepEqual(left, ['new']);
    assert.equal(await pruneDiagnosticBlobs(db as never, undefined, '2026-12-10T00:00:00Z'), 0);
  });
});
