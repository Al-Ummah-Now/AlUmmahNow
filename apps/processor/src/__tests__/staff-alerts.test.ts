/**
 * POST /internal/staff-alerts: one kind to one staff member's Admin app installs, in each device's language, a fixed
 * sentence and nothing else. Real SQL; a recording push provider: no real pushes.
 */
import { createLogger } from '@al-ummah/logger';
import { STAFF_ALERT_KINDS } from '@al-ummah/shared-types';
import type { PushProvider, PushProviders, PushResult, PushTarget, StaffNotice } from '../push/provider';
import { handleStaffAlert, staffNotice } from '../staff-alerts';
import { createSqliteD1 } from './sqlite-d1';

const logger = createLogger('staff-alerts-test', { logLevel: 'error' });

class Recorder implements PushProvider {
  readonly name = 'recorder';
  notices: Array<{ installId: string; notice: StaffNotice }> = [];
  constructor(private readonly answer: (t: PushTarget) => PushResult = () => ({ ok: true })) {}
  async send(): Promise<PushResult> {
    throw new Error('staff alerts never use send()');
  }
  async sendAlert(): Promise<PushResult> {
    throw new Error('staff alerts never use sendAlert()');
  }
  async sendNotice(target: PushTarget, notice: StaffNotice): Promise<PushResult> {
    this.notices.push({ installId: target.installId, notice });
    return this.answer(target);
  }
}
const all = (p: PushProvider): PushProviders => ({ apns: p, fcm: p, wns: p, webpush: p });

describe('staff alerts', () => {
  let db: ReturnType<typeof createSqliteD1>;
  const call = async (body: unknown, provider: PushProvider = new Recorder(), method = 'POST') => {
    const res = await handleStaffAlert(new Request('https://processor.internal/internal/staff-alerts', { method, ...(method === 'POST' ? { body: JSON.stringify(body) } : {}) }), { NOTIFICATIONS_DB: db }, all(provider), logger);
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };

  beforeEach(() => {
    db = createSqliteD1();
    const device = db.raw.prepare("INSERT INTO push_devices (install_id, user_id, app, platform, provider, token, locale, created_at, updated_at) VALUES (?, ?, ?, 'ios', 'apns', ?, ?, 1, 1)");
    device.run('phone-1', 'staff1', 'admin', 't1', 'en-GB');
    device.run('tablet-1', 'staff1', 'admin', 't2', 'ar');
    device.run('viewer-1', 'staff1', 'viewer', 't3', 'en');
    device.run('phone-2', 'staff2', 'admin', 't4', 'en');
  });

  it('reaches that person’s Admin app installs only, each in its own language', async () => {
    const p = new Recorder();
    expect(await call({ kind: 'approvals', userId: 'staff1' }, p)).toEqual({ status: 200, body: { devices: 2, sent: 2, failed: 0 } });
    const byInstall = Object.fromEntries(p.notices.map((n) => [n.installId, n.notice]));
    expect(byInstall).toEqual({ 'phone-1': staffNotice('approvals', 'en'), 'tablet-1': staffNotice('approvals', 'ar') });
    expect(byInstall['tablet-1']).toMatchObject({ title: 'الموافقات', body: 'هناك ما ينتظر موافقتك.', actionUrl: '/approvals', urgent: false });
  });

  it('only the site being down is urgent, and no sentence holds a figure', () => {
    for (const kind of STAFF_ALERT_KINDS) {
      for (const locale of ['en', 'ar', null]) {
        const notice = staffNotice(kind, locale);
        expect(notice.urgent).toBe(kind === 'site_down');
        expect(`${notice.title} ${notice.body}`).not.toMatch(/\p{Nd}/u);
      }
    }
  });

  it('forgets a device whose token is gone and counts only the ones worth another try', async () => {
    const p = new Recorder((t) => (t.installId === 'phone-1' ? { ok: false, invalidToken: true, error: 'Unregistered' } : { ok: false, invalidToken: false, error: '503' }));
    expect((await call({ kind: 'costs', userId: 'staff1' }, p)).body).toEqual({ devices: 2, sent: 0, failed: 1 });
    expect(db.raw.prepare('SELECT install_id FROM push_devices ORDER BY install_id').all()).toEqual([{ install_id: 'phone-2' }, { install_id: 'tablet-1' }, { install_id: 'viewer-1' }]);
  });

  it('refuses anything else', async () => {
    expect((await call({ kind: 'gossip', userId: 'staff1' })).status).toBe(400);
    expect((await call({ kind: 'costs' })).status).toBe(400);
    expect((await call(null, new Recorder(), 'GET')).status).toBe(404);
    expect((await call({ kind: 'costs', userId: 'nobody' })).body).toEqual({ devices: 0, sent: 0, failed: 0 });
  });
});
