/**
 * /api/retention (#1432): Platform settings → Retention. Every admin reads it; super admins
 * (ops:manage) change it, each change audited; out-of-range values are refused.
 */
import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { clearRetentionCache, errorRetentionDays, RETENTION_AUDIT_KEY, RETENTION_SETTINGS_KEY, softDeleteDays } from '@al-ummah/shared-types';
import router from '../src/routers/retention.router';
import { isStaleActionVersion } from '../src/lib/errors-store';
import { toView } from '../src/lib/invites';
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

function setup(roles: string[]) {
  const settings = bucket();
  const env = { REPORTS_DB: sqliteD1(), global_settings: settings };
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('auth' as never, { userId: 'admin-1', roles } as never);
    await next();
  });
  app.route('/api/retention', router);
  const req = (path: string, init?: RequestInit) => app.request(path, init, env as never);
  const audit = async () => ((await env.REPORTS_DB.prepare('SELECT key, old_value, new_value, actor_id FROM site_settings_log').all<any>()).results ?? []).map((r: any) => ({ ...r }));
  return { req, audit, settings };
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
    const { req, audit, settings } = setup(['super_admin']);
    const res = (await (await req('/api/retention', put({ softDeleteDays: 60, errorDays: 14 }))).json()) as any;
    assert.equal(res.changed, true);
    assert.equal(res.result.softDeleteDays, 60);
    assert.equal(res.result.isDefault, false);
    assert.equal(JSON.parse(settings.store.get(RETENTION_SETTINGS_KEY)!).updatedBy, 'admin-1');
    assert.equal(softDeleteDays(), 60);
    assert.equal(errorRetentionDays(), 14);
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

  it('the setting reaches the code that used fixed 30 days: invites, error retention and stale versions', async () => {
    const { req } = setup(['super_admin']);
    await req('/api/retention', put({ softDeleteDays: 7, errorDays: 10 }));
    const view = toView({ id: 'i', deleted_at: '2026-12-01T00:00:00.000Z', purge_requested_at: null } as never);
    assert.equal(view.purgeAfter, '2026-12-08T00:00:00.000Z');
    const now = new Date('2026-12-20T00:00:00Z');
    assert.equal(isStaleActionVersion('2026-12-09T00:00:00Z', now), true, '11 days old with a 10-day retention');
    assert.equal(isStaleActionVersion('2026-12-11T00:00:00Z', now), false);
    clearRetentionCache();
    assert.equal(isStaleActionVersion('2026-12-09T00:00:00Z', now), false, 'the 30-day default again');
  });
});
