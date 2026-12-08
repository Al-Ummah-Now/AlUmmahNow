import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { runWithErrorTrail } from '@al-ummah/shared-types/error-trail';
import { audit } from '../src/lib/authModeration';
import { auditViaLabel } from '@al-ummah/shared-types';
import { adminRequestOrigin, auditOriginJson } from '../src/lib/request-origin';
import { readAuditFeed } from '../src/lib/audit/feed';
import { readAudit, writeAudit } from '../src/lib/content/audit';
import { sqliteD1 } from './d1-sqlite';

describe('audit rows record where the admin acted from', () => {
  it("admin-web's forwarded browser hints win over its own server request; native apps name themselves", () => {
    const viaWeb = new Request('https://admin.api.alummahnow.net/api/videos/v1', {
      headers: { 'X-Client-User-Agent': 'Mozilla/5.0 (iPad; CPU OS 18_1 like Mac OS X) Safari/604.1', 'X-Client-Country': 'SA', 'user-agent': 'undici' },
    });
    assert.deepEqual(adminRequestOrigin(viaWeb, {}), { surface: 'admin', source: 'direct', country: 'SA', device: 'tablet' });
    const native = new Request('https://admin.api.alummahnow.net/api/review/queue', { headers: { 'x-aun-client': 'aun-admin/1.2.0 (iOS 18.1)' } });
    assert.equal(adminRequestOrigin(native, {})?.surface, 'ios');
  });

  it('an audit row written during a request stores its origin; outside a request, null', async () => {
    const db = sqliteD1();
    const origin = { surface: 'android' as const, app: 'aun-admin', appVersion: '1.2.0', source: 'direct', device: 'phone' as const, country: 'EG', referrerHost: 'x.example', entry: '/api/x' };
    await runWithErrorTrail({ origin }, () => audit(db as never, { actorId: 'usr_admin1', action: 'test_action', targetType: 'user', targetId: 'usr_2' }));
    await audit(db as never, { actorId: 'usr_admin1', action: 'cron_action', targetType: 'user', targetId: 'usr_3' });
    const rows = (await db.prepare('SELECT action, origin FROM admin_audit_log ORDER BY action').all<{ action: string; origin: string | null }>()).results;
    assert.equal(rows.find((r) => r.action === 'cron_action')!.origin, null);
    // Surface, app, version, device and country only (no referrer or page)
    assert.deepEqual(JSON.parse(rows.find((r) => r.action === 'test_action')!.origin!), { surface: 'android', app: 'aun-admin', appVersion: '1.2.0', device: 'phone', country: 'EG' });
    assert.equal(auditOriginJson(), null);
  });

  it('an agent\'s call keeps how it was made, cleaned and bounded; the feed shows it as "via …" in en and ar (#2411)', async () => {
    const db = sqliteD1();
    const base = { source: 'direct', device: 'desktop' as const, country: 'EG', referrerHost: 'x.example', entry: '/api/x' };
    const studio = { ...base, surface: 'macos' as const, app: 'aun-studio', clientId: 'aun-studio-desktop', agentName: 'Claude\u202E\u200B', agentReported: true };
    const token = { ...base, surface: 'api' as const, clientId: 'c'.repeat(500), clientName: 'Cursor\n\tApp' };
    await runWithErrorTrail({ origin: studio }, () => audit(db as never, { actorId: 'usr_admin1', action: 'studio_action', targetType: 'user', targetId: 'usr_2' }));
    await runWithErrorTrail({ origin: token }, () => audit(db as never, { actorId: 'usr_admin1', action: 'token_action', targetType: 'user', targetId: 'usr_3' }));
    await runWithErrorTrail({ origin: { ...base, surface: 'admin' as const } }, () => audit(db as never, { actorId: 'usr_admin1', action: 'person_action', targetType: 'user', targetId: 'usr_4' }));
    // A row from before this change kept no via fields; one written before migration 0041 has none at all
    await db.prepare(`INSERT INTO admin_audit_log (id, actor_id, actor_email, action, target_type, target_id, metadata, created_at, origin) VALUES ('legacy1', 'usr_admin1', NULL, 'legacy_action', 'user', 'usr_5', NULL, '2020-01-01T00:00:00.000Z', '{"surface":"admin"}')`).run();
    await db.prepare(`INSERT INTO admin_audit_log (id, actor_id, actor_email, action, target_type, target_id, metadata, created_at, origin) VALUES ('legacy2', 'usr_admin1', NULL, 'legacy_null', 'user', 'usr_6', NULL, '2020-01-01T00:00:00.000Z', NULL)`).run();

    const stored = Object.fromEntries((await db.prepare('SELECT action, origin FROM admin_audit_log').all<{ action: string; origin: string | null }>()).results.map((r) => [r.action, r.origin ? JSON.parse(r.origin) : null]));
    assert.deepEqual(stored.studio_action, { surface: 'macos', app: 'aun-studio', device: 'desktop', country: 'EG', clientId: 'aun-studio-desktop', agentName: 'Claude', agentReported: true });
    assert.equal(stored.token_action.clientId.length, 200, 'client id bounded');
    assert.equal(stored.token_action.clientName, 'Cursor App', 'control characters removed');
    assert.equal(stored.token_action.referrerHost, undefined);
    assert.deepEqual(stored.person_action, { surface: 'admin', device: 'desktop', country: 'EG' }, "a person's own action keeps no via fields");

    const { items } = await readAuditFeed(db as never, { limit: 25 });
    const by = (action: string) => items.find((e) => e.action === action)!;
    assert.equal(auditViaLabel(by('studio_action').via, 'en'), 'via Claude in Studio');
    assert.equal(auditViaLabel(by('studio_action').via, 'ar'), 'عبر Claude في الاستوديو');
    assert.equal(auditViaLabel(by('token_action').via, 'en'), 'via Cursor App');
    assert.equal(auditViaLabel(by('token_action').via, 'ar'), 'عبر Cursor App');
    for (const action of ['person_action', 'legacy_action', 'legacy_null']) assert.equal('via' in by(action), false, action);

    // Per-item history (readAudit -> AuditCard / AuditEntryList) also surfaces via (#2411)
    await runWithErrorTrail({ origin: studio }, () => writeAudit(db as never, { kind: 'video', id: 'vid_1', action: 'video.suspend', actorId: 'usr_admin1' }));
    await runWithErrorTrail({ origin: { ...base, surface: 'admin' as const } }, () => writeAudit(db as never, { kind: 'video', id: 'vid_1', action: 'video.restore', actorId: 'usr_admin1' }));
    const history = await readAudit(db as never, { kind: 'video', id: 'vid_1', limit: 10 });
    assert.equal(auditViaLabel(history.find((e) => e.action === 'video.suspend')!.via, 'en'), 'via Claude in Studio');
    assert.equal(auditViaLabel(history.find((e) => e.action === 'video.suspend')!.via, 'ar'), 'عبر Claude في الاستوديو');
    assert.equal('via' in history.find((e) => e.action === 'video.restore')!, false);
  });
});
