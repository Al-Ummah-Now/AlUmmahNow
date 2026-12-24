/**
 * Review alerts for the Admin app (#1265): only who asked for them and may review, once an hour, by the
 * rota; claim clears; decided; never child safety; timings; and nothing sensitive in a push. Real SQL (notifications + reports migrations),
 * recording push providers: no real pushes.
 */
import { createLogger } from '@al-ummah/logger';
import {
  MessageType,
  isOnCall,
  reviewAlertRecipients,
  reviewAlertText,
  reviewDecidedText,
  validateReviewAlertSettings,
  REVIEW_ALERT_SETTINGS_KEY,
  type ReviewAlertPayload,
  type ReviewAlertSettings,
} from '@al-ummah/shared-types';
import { handleReviewAlert, processReviewAlertBatch } from '../review-alerts/consumer';
import { handleReviewAlertsInternal } from '../review-alerts/internal';
import { purgeExpiredReviewAlerts, REVIEW_ALERT_RETENTION_MS } from '../review-alerts/store';
import type { AlertPush, PushProvider, PushProviders, PushResult, PushTarget, StaffNotice } from '../push/provider';
import { createSqliteD1, REPORTS_MIGRATIONS_DIR } from './sqlite-d1';

const logger = createLogger('review-alerts-test', { logLevel: 'error' });

class Recorder implements PushProvider {
  readonly name = 'recorder';
  alerts: Array<{ target: PushTarget; alert: AlertPush }> = [];
  notices: Array<{ target: PushTarget; notice: StaffNotice }> = [];
  constructor(private readonly answer: (t: PushTarget) => PushResult = () => ({ ok: true })) {}
  async send(): Promise<PushResult> {
    throw new Error('review alerts never use send()');
  }
  async sendAlert(target: PushTarget, alert: AlertPush): Promise<PushResult> {
    this.alerts.push({ target, alert });
    return this.answer(target);
  }
  async sendNotice(target: PushTarget, notice: StaffNotice): Promise<PushResult> {
    this.notices.push({ target, notice });
    return this.answer(target);
  }
  /** Who got a visible alert that an item waits. */
  get waiting(): string[] {
    return this.alerts.filter((a) => a.alert.kind === 'alert').map((a) => a.target.userId).sort();
  }
}
const all = (p: PushProvider): PushProviders => ({ apns: p, fcm: p, wns: p, webpush: p });

// 2026-11-16 is a Monday; 10:00 UTC
const MONDAY_10_UTC = Date.UTC(2026, 10, 16, 10, 0);

const always = [{ days: [0, 1, 2, 3, 4, 5, 6], start: '00:00', end: '24:00' }];
function settings(overrides: Partial<ReviewAlertSettings> = {}): ReviewAlertSettings {
  return {
    enabled: true,
    escalateAllAfterSeconds: 120,
    escalateSeniorsAfterSeconds: 240,
    owners: ['owner'],
    rota: [
      { userId: 'oncall', senior: false, timeZone: 'UTC', shifts: always },
      { userId: 'offcall', senior: false, timeZone: 'UTC', shifts: [] },
      { userId: 'senior-on', senior: true, timeZone: 'UTC', shifts: always },
      { userId: 'senior-off', senior: true, timeZone: 'UTC', shifts: [] },
      { userId: 'paused', senior: true, timeZone: 'UTC', shifts: always, paused: true },
    ],
    ...overrides,
  };
}

describe('rota rules (shared-types)', () => {
  it('time zone shifts the window', () => {
    const riyadh = { userId: 'r', senior: false, timeZone: 'Asia/Riyadh', shifts: [{ days: [1], start: '13:00', end: '14:00' }] };
    expect(isOnCall(riyadh, MONDAY_10_UTC)).toBe(true); // 10:00 UTC = 13:00 Riyadh
    expect(isOnCall({ ...riyadh, timeZone: 'UTC' }, MONDAY_10_UTC)).toBe(false);
    const night = { userId: 'n', senior: false, timeZone: 'UTC', shifts: [{ days: [0], start: '22:00', end: '11:00' }] };
    expect(isOnCall(night, MONDAY_10_UTC)).toBe(true); // Sunday's night shift runs into Monday morning
    expect(isOnCall({ ...night, shifts: [{ days: [1], start: '22:00', end: '11:00' }] }, MONDAY_10_UTC)).toBe(false);
  });

  it('steps: on call first, then every eligible reviewer, then seniors and owners; paused never', () => {
    const s = settings();
    expect(reviewAlertRecipients(s, { seniorOnly: false }, 0, MONDAY_10_UTC)).toEqual(['oncall', 'senior-on']);
    expect(reviewAlertRecipients(s, { seniorOnly: false }, 1, MONDAY_10_UTC)).toEqual(['offcall', 'oncall', 'senior-off', 'senior-on']);
    expect(reviewAlertRecipients(s, { seniorOnly: false }, 2, MONDAY_10_UTC)).toEqual(['owner', 'senior-off', 'senior-on']);
  });

  it('minor-present and escalated items reach senior reviewers only, at every step', () => {
    const s = settings();
    for (const step of [0, 1, 2] as const) {
      const r = reviewAlertRecipients(s, { seniorOnly: true }, step, MONDAY_10_UTC);
      expect(r.some((u) => u === 'oncall' || u === 'offcall' || u === 'paused')).toBe(false);
    }
    expect(reviewAlertRecipients(s, { seniorOnly: true }, 0, MONDAY_10_UTC)).toEqual(['senior-on']);
    expect(reviewAlertRecipients({ ...s, enabled: false }, { seniorOnly: false }, 2, MONDAY_10_UTC)).toEqual([]);
  });

  it('validates admin input', () => {
    expect(validateReviewAlertSettings(settings()).ok).toBe(true);
    expect(validateReviewAlertSettings({ ...settings(), escalateSeniorsAfterSeconds: 60 }).ok).toBe(false);
    expect(validateReviewAlertSettings({ ...settings(), escalateAllAfterSeconds: 5 }).ok).toBe(false);
    expect(validateReviewAlertSettings({ ...settings(), rota: [{ userId: 'a', senior: false, timeZone: 'Mars/Base', shifts: [] }] }).ok).toBe(false);
    expect(validateReviewAlertSettings({ ...settings(), rota: [{ userId: 'a', senior: false, timeZone: 'UTC', shifts: [{ days: [7], start: '00:00', end: '01:00' }] }] }).ok).toBe(false);
    const dup = settings().rota[0];
    expect(validateReviewAlertSettings({ ...settings(), rota: [dup, dup] }).ok).toBe(false);
  });

  it('push text is a fixed sentence, in en and ar', () => {
    expect(reviewAlertText('en')).toEqual({ title: 'Review queue', body: 'An item is waiting for review.', openLabel: 'Open', claimLabel: 'Claim', groupTitle: 'Admin · Review queue' });
    expect(reviewAlertText('ar-SA').body).toBe('عنصر ينتظر المراجعة.');
    expect(reviewDecidedText(null).body).toBe('A review you were following has been decided.');
    expect(reviewDecidedText('ar').body).toBe('اتُّخذ القرار في مراجعة كنت تتابعها.');
  });
});

describe('review alerts consumer', () => {
  let db: ReturnType<typeof createSqliteD1>;
  let reports: ReturnType<typeof createSqliteD1>;
  let queued: Array<{ body: any; delaySeconds?: number }>;
  let env: any;

  const setSettings = (s: ReviewAlertSettings) =>
    reports.raw.prepare('INSERT OR REPLACE INTO site_settings (key, value, updated_by, updated_at) VALUES (?, ?, ?, ?)').run(REVIEW_ALERT_SETTINGS_KEY, JSON.stringify(s), 'admin', '2026-11-13');
  const device = (installId: string, userId: string, app = 'admin', provider = 'apns', locale = 'en') =>
    db.raw
      .prepare("INSERT INTO push_devices (install_id, user_id, app, platform, provider, token, locale, created_at, updated_at) VALUES (?, ?, ?, 'ios', ?, ?, ?, 0, 0)")
      .run(installId, userId, app, provider, `tok-${installId}`, locale);
  const staff = (userId: string, role = 'moderator', active = 1) =>
    reports.raw.prepare("INSERT INTO admin_staff (user_id, role, active, last_seen_at, created_at, updated_at) VALUES (?, ?, ?, '', '', '')").run(userId, role, active);
  const turnOn = (userId: string, kind = 'review_waiting') => reports.raw.prepare('INSERT INTO admin_review_push (user_id, kind, enabled) VALUES (?, ?, 1)').run(userId, kind);
  const review = (id = 'rev-1', extra: Record<string, unknown> = {}) => {
    const cells = { id, subject_type: 'video', subject_id: `v-${id}`, status: 'in_review', mode: 'enforce', created_at: '', updated_at: '', ...extra };
    reports.raw.prepare(`INSERT INTO content_reviews (${Object.keys(cells).join(', ')}) VALUES (${Object.keys(cells).map(() => '?').join(', ')})`).run(...(Object.values(cells) as never[]));
  };
  const decide = (status = 'approved') => reports.raw.prepare("UPDATE content_reviews SET status = ? WHERE id = 'rev-1'").run(status);
  const sentAt = (userId: string, kind = 'review_waiting') => (reports.raw.prepare('SELECT sent_at FROM admin_review_push WHERE user_id = ? AND kind = ?').get(userId, kind) as any).sent_at;
  const row = (id = 'rev-1') => db.raw.prepare('SELECT * FROM review_alerts WHERE review_id = ?').get(id) as any;
  const held = (over: Partial<ReviewAlertPayload> = {}): ReviewAlertPayload => ({
    event: 'held',
    reviewId: 'rev-1',
    videoId: 'vid-secret-1',
    reason: 'nsfw',
    seniorOnly: false,
    deadlineAt: MONDAY_10_UTC + 5 * 60000,
    at: MONDAY_10_UTC,
    ...over,
  });

  beforeEach(() => {
    db = createSqliteD1();
    reports = createSqliteD1(REPORTS_MIGRATIONS_DIR);
    queued = [];
    env = {
      NOTIFICATIONS_DB: db,
      REPORTS_DB: reports,
      REVIEW_ALERTS_QUEUE: { send: async (body: any, opts?: { delaySeconds?: number }) => void queued.push({ body, delaySeconds: opts?.delaySeconds }) },
    };
    setSettings(settings());
    for (const u of ['oncall', 'offcall', 'senior-on', 'senior-off', 'paused', 'owner']) {
      device(`adm-${u}`, u);
      staff(u);
      turnOn(u);
    }
    review();
    device('viewer-oncall', 'oncall', 'viewer');
    device('studio-oncall', 'oncall', 'studio');
  });

  it('held: pushes the on-call reviewers’ Admin installs only, schedules both escalations, records the timings', async () => {
    const p = new Recorder();
    const out = await handleReviewAlert(env, all(p), held(), logger, MONDAY_10_UTC + 800);
    expect(out.status).toBe('sent');
    expect(p.alerts.map((a) => a.target.installId).sort()).toEqual(['adm-oncall', 'adm-senior-on']);
    expect(p.alerts.every((a) => a.target.app === 'admin')).toBe(true);
    expect(queued.map((q) => [q.body.type, q.body.payload.step, q.delaySeconds])).toEqual([
      [MessageType.ReviewAlert, 1, 119],
      [MessageType.ReviewAlert, 2, 239],
    ]);
    expect(row()).toMatchObject({ held_at: MONDAY_10_UTC, alerted_at: MONDAY_10_UTC + 800, senior_only: 0, video_id: 'vid-secret-1' });
    expect(JSON.parse(row().alerted_users)).toEqual(['oncall', 'senior-on']);
  });

  it('a push says only that an item waits: no reason, title, channel, video id, thumbnail or media URL', async () => {
    const p = new Recorder();
    await handleReviewAlert(env, all(p), held(), logger, MONDAY_10_UTC + 60000);
    const alert = p.alerts[0].alert;
    expect(alert).toEqual({ kind: 'alert', reviewId: 'rev-1', title: 'Review queue', body: 'An item is waiting for review.', openLabel: 'Open', claimLabel: 'Claim', groupTitle: 'Admin · Review queue', actionUrl: '/moderation/review/rev-1', ttlSeconds: 600 });
    expect(JSON.stringify(p.alerts)).not.toContain('vid-secret-1');
  });

  it('escalation step 1 reaches every eligible reviewer not alerted yet; step 2 the seniors and owners', async () => {
    const p = new Recorder();
    await handleReviewAlert(env, all(p), held(), logger, MONDAY_10_UTC);
    p.alerts = [];
    await handleReviewAlert(env, all(p), { event: 'escalate', reviewId: 'rev-1', step: 1, at: MONDAY_10_UTC }, logger, MONDAY_10_UTC + 120000);
    expect(p.alerts.map((a) => a.target.userId).sort()).toEqual(['offcall', 'senior-off']);
    p.alerts = [];
    await handleReviewAlert(env, all(p), { event: 'escalate', reviewId: 'rev-1', step: 2, at: MONDAY_10_UTC }, logger, MONDAY_10_UTC + 240000);
    expect(p.alerts.map((a) => a.target.userId)).toEqual(['owner']);
    expect(row()).toMatchObject({ escalated_at: MONDAY_10_UTC + 120000, seniors_at: MONDAY_10_UTC + 240000 });
  });

  /** The hold and both escalations, then a decision by someone else. */
  const wholeLife = async (p: Recorder, over: Partial<ReviewAlertPayload> = {}) => {
    await handleReviewAlert(env, all(p), held(over), logger, MONDAY_10_UTC);
    for (const step of [1, 2] as const) await handleReviewAlert(env, all(p), { event: 'escalate', reviewId: 'rev-1', step, at: MONDAY_10_UTC }, logger, MONDAY_10_UTC + step * 120000);
    await handleReviewAlert(env, all(p), { event: 'claimed', reviewId: 'rev-1', userId: 'oncall', at: MONDAY_10_UTC + 250000 }, logger, MONDAY_10_UTC + 250000);
    decide();
    await handleReviewAlert(env, all(p), { event: 'decided', reviewId: 'rev-1', userId: 'boss', at: MONDAY_10_UTC + 260000 }, logger, MONDAY_10_UTC + 260000);
  };

  it.each([
    ['the message says so', { seniorOnly: true, reason: 'minor' }, () => undefined],
    ['the review was escalated', {}, () => void reports.raw.prepare("UPDATE content_reviews SET escalate = 1 WHERE id = 'rev-1'").run()],
    ['an appeal of an escalated review', {}, () => review('old', { subject_id: 'v-rev-1', status: 'rejected', escalate: 1 })],
    ['the item is under a case', {}, () => void reports.raw.prepare("INSERT INTO csam_cases (id, matched_url, url_key, source, status, item_type, item_id, detected_at, created_by, created_at, updated_at) VALUES ('c', 'u', 'u', 'paste', 'containing', 'video', 'v-rev-1', '', '', '', '')").run()],
  ] as Array<[string, Partial<ReviewAlertPayload>, () => void]>)('child safety is never told to anyone, at any step: %s', async (_name, over, prepare) => {
    prepare();
    for (const u of ['oncall', 'senior-on', 'owner']) turnOn(u, 'review_decided');
    const p = new Recorder();
    await wholeLife(p, over);
    expect(p.alerts).toEqual([]);
    expect(p.notices).toEqual([]);
  });

  it('off by default, and the role is read again before every send', async () => {
    reports.raw.exec("UPDATE admin_review_push SET enabled = 0 WHERE user_id = 'oncall'");
    reports.raw.exec("UPDATE admin_staff SET active = 0 WHERE user_id = 'senior-on'");
    for (const u of ['new-mod', 'silent-mod']) {
      device(`adm-${u}`, u);
      staff(u);
    }
    turnOn('new-mod');
    // Turned it on, then left the staff list for good
    device('adm-stranger', 'stranger');
    turnOn('stranger');
    const p = new Recorder();
    await handleReviewAlert(env, all(p), held(), logger, MONDAY_10_UTC);
    // Not on the rota: told at once
    expect(p.waiting).toEqual(['new-mod']);
    reports.raw.exec("DELETE FROM admin_staff WHERE user_id = 'offcall'");
    await handleReviewAlert(env, all(p), { event: 'escalate', reviewId: 'rev-1', step: 1, at: MONDAY_10_UTC }, logger, MONDAY_10_UTC + 120000);
    expect(p.waiting).toEqual(['new-mod', 'senior-off']);
  });

  it('a reviewer without another staff role is told too, until the role is gone', async () => {
    reports.raw.exec("DELETE FROM admin_review_push; INSERT INTO review_staff (user_id, role, updated_at) VALUES ('rev-a', 'content_reviewer', ''), ('rev-b', 'senior_reviewer', '')");
    for (const u of ['rev-a', 'rev-b']) {
      device(`adm-${u}`, u);
      turnOn(u);
    }
    const p = new Recorder();
    await handleReviewAlert(env, all(p), held(), logger, MONDAY_10_UTC);
    expect(p.waiting).toEqual(['rev-a', 'rev-b']);
    reports.raw.exec("DELETE FROM review_staff WHERE user_id = 'rev-a'");
    review('rev-2');
    await handleReviewAlert(env, all(p), held({ reviewId: 'rev-2' }), logger, MONDAY_10_UTC + 3600000);
    expect(p.waiting).toEqual(['rev-a', 'rev-b', 'rev-b']);
  });

  it('one an hour for each person, however many items are held; an hour nobody’s device took is given back', async () => {
    const p = new Recorder();
    review('rev-2');
    review('rev-3');
    await handleReviewAlert(env, all(p), held(), logger, MONDAY_10_UTC);
    await handleReviewAlert(env, all(p), held({ reviewId: 'rev-2' }), logger, MONDAY_10_UTC + 3599000);
    expect(p.waiting).toEqual(['oncall', 'senior-on']);
    const down = new Recorder(() => ({ ok: false, invalidToken: false, error: '503' }));
    await handleReviewAlert(env, all(down), held({ reviewId: 'rev-3' }), logger, MONDAY_10_UTC + 3600000);
    expect(down.waiting).toEqual(['oncall', 'senior-on']);
    expect(sentAt('oncall')).toBe(0);
    await handleReviewAlert(env, all(p), held({ reviewId: 'rev-3', at: MONDAY_10_UTC + 3601000 }), logger, MONDAY_10_UTC + 3601000);
    expect(p.waiting).toEqual(['oncall', 'oncall', 'senior-on', 'senior-on']);
    expect(sentAt('oncall')).toBe(MONDAY_10_UTC + 3601000);
  });

  it('two holds at once send each person one alert', async () => {
    review('rev-2');
    const p = new Recorder();
    await Promise.all(['rev-1', 'rev-2'].map((reviewId) => handleReviewAlert(env, all(p), held({ reviewId }), logger, MONDAY_10_UTC)));
    expect(p.waiting).toEqual(['oncall', 'senior-on']);
  });

  it('nobody is told about a review that no longer waits, nor about an appeal of their own rejection', async () => {
    const p = new Recorder();
    decide('rejected');
    await handleReviewAlert(env, all(p), held(), logger, MONDAY_10_UTC);
    expect(p.waiting).toEqual([]);
    reports.raw.exec("UPDATE content_reviews SET decided_by = 'oncall' WHERE id = 'rev-1'");
    review('rev-2', { subject_id: 'v-rev-1', status: 'appealed', appeal_of: 'rev-1' });
    await handleReviewAlert(env, all(p), held({ reviewId: 'rev-2', reason: 'appeal' }), logger, MONDAY_10_UTC);
    expect(p.waiting).toEqual(['senior-on']);
  });

  it('decided: tells only who claimed it or was alerted, and turned that on; not the person who decided', async () => {
    for (const u of ['oncall', 'offcall', 'senior-on', 'owner']) turnOn(u, 'review_decided');
    const p = new Recorder();
    await handleReviewAlert(env, all(p), held(), logger, MONDAY_10_UTC);
    // Alerted: oncall, senior-on. Claimed without an alert: offcall. The owner had nothing to do with it.
    await handleReviewAlert(env, all(p), { event: 'claimed', reviewId: 'rev-1', userId: 'offcall', at: MONDAY_10_UTC + 1 }, logger, MONDAY_10_UTC + 1);
    decide('rejected');
    const done = { event: 'decided', reviewId: 'rev-1', userId: 'oncall', at: MONDAY_10_UTC + 2 } as const;
    await handleReviewAlert(env, all(p), done, logger, MONDAY_10_UTC + 2);
    expect(p.notices.map((n) => n.target.userId).sort()).toEqual(['offcall', 'senior-on']);
    expect(p.notices[0].notice).toEqual({ alert: 'review_decided', title: 'Review queue', body: 'A review you were following has been decided.', actionUrl: '/moderation/review/rev-1', urgent: false, ttlSeconds: 3600 });
    // Decided again after an undo, or the message came twice: still one an hour
    await handleReviewAlert(env, all(p), done, logger, MONDAY_10_UTC + 3);
    expect(p.notices).toHaveLength(2);
  });

  it('decided: handed on to a senior reviewer, or undone since, only clears the devices', async () => {
    turnOn('senior-on', 'review_decided');
    const p = new Recorder();
    await handleReviewAlert(env, all(p), held(), logger, MONDAY_10_UTC);
    await handleReviewAlert(env, all(p), { event: 'decided', reviewId: 'rev-1', userId: 'oncall', at: MONDAY_10_UTC + 2 }, logger, MONDAY_10_UTC + 2);
    expect(p.alerts.filter((a) => a.alert.kind === 'clear').map((a) => a.target.userId).sort()).toEqual(['oncall', 'senior-on']);
    expect(p.notices).toEqual([]);
  });

  it('claim stops the escalations and silently clears the other reviewers’ devices', async () => {
    const p = new Recorder();
    await handleReviewAlert(env, all(p), held(), logger, MONDAY_10_UTC);
    await handleReviewAlert(env, all(p), { event: 'opened', reviewId: 'rev-1', userId: 'oncall', at: MONDAY_10_UTC + 30000 }, logger);
    p.alerts = [];
    await handleReviewAlert(env, all(p), { event: 'claimed', reviewId: 'rev-1', userId: 'oncall', at: MONDAY_10_UTC + 40000 }, logger);
    expect(p.alerts.map((a) => [a.target.userId, a.alert.kind])).toEqual([['senior-on', 'clear']]);
    expect(p.alerts[0].alert).toEqual({ kind: 'clear', reviewId: 'rev-1', ttlSeconds: 3600 });
    p.alerts = [];
    const esc = await handleReviewAlert(env, all(p), { event: 'escalate', reviewId: 'rev-1', step: 1, at: MONDAY_10_UTC }, logger, MONDAY_10_UTC + 120000);
    expect(esc).toMatchObject({ status: 'skipped', reason: 'already_handled' });
    expect(p.alerts).toEqual([]);
    await handleReviewAlert(env, all(p), { event: 'decided', reviewId: 'rev-1', userId: 'oncall', at: MONDAY_10_UTC + 150000 }, logger);
    expect(p.alerts.map((a) => a.target.userId).sort()).toEqual(['oncall', 'senior-on']);
    expect(row()).toMatchObject({ opened_at: MONDAY_10_UTC + 30000, opened_by: 'oncall', claimed_at: MONDAY_10_UTC + 40000, claimed_by: 'oncall', decided_at: MONDAY_10_UTC + 150000 });
  });

  it('a queue retry of the same hold does not alert anyone twice; a new hold (appeal) starts over', async () => {
    const p = new Recorder();
    await handleReviewAlert(env, all(p), held(), logger, MONDAY_10_UTC);
    await handleReviewAlert(env, all(p), held(), logger, MONDAY_10_UTC + 1000);
    expect(p.alerts).toHaveLength(2);
    const stale = await handleReviewAlert(env, all(p), { event: 'escalate', reviewId: 'rev-1', step: 1, at: MONDAY_10_UTC - 1 }, logger, MONDAY_10_UTC + 120000);
    expect(stale).toMatchObject({ status: 'skipped', reason: 'superseded' });
    await handleReviewAlert(env, all(p), held({ reason: 'appeal', at: MONDAY_10_UTC + 3600000 }), logger, MONDAY_10_UTC + 3600000);
    expect(p.alerts).toHaveLength(4);
    expect(row()).toMatchObject({ reason: 'appeal', claimed_at: null });
  });

  it('alerts off: nothing is pushed or scheduled, the timings are still recorded', async () => {
    setSettings(settings({ enabled: false }));
    turnOn('oncall', 'review_decided');
    const p = new Recorder();
    await wholeLife(p);
    expect(p.alerts).toEqual([]);
    expect(p.notices).toEqual([]);
    expect(queued).toEqual([]);
    expect(row()).toMatchObject({ held_at: MONDAY_10_UTC, alerted_at: null });
  });

  it('prunes tokens the provider rejected; a failed send leaves alerted_at unset', async () => {
    const p = new Recorder((t) => (t.userId === 'oncall' ? { ok: false, invalidToken: true, error: 'Unregistered' } : { ok: false, invalidToken: false, error: '503' }));
    await handleReviewAlert(env, all(p), held(), logger, MONDAY_10_UTC);
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM push_devices WHERE install_id = 'adm-oncall'").get()).toEqual({ n: 0 });
    expect(row().alerted_at).toBeNull();
  });

  it('batch: malformed messages are dropped (acked); a store failure retries', async () => {
    const ack = jest.fn();
    const retry = jest.fn();
    await processReviewAlertBatch({ messages: [{ body: { id: 'x', type: MessageType.ReviewAlert, timestamp: 0, payload: { event: 'held' } } as any, ack, retry }] }, env, all(new Recorder()), logger);
    expect(ack).toHaveBeenCalled();
    const broken = { ...env, NOTIFICATIONS_DB: { prepare: () => { throw new Error('D1 down'); } } };
    await processReviewAlertBatch({ messages: [{ body: { id: 'y', type: MessageType.ReviewAlert, timestamp: 0, payload: held() } as any, ack, retry }] }, broken, all(new Recorder()), logger);
    expect(retry).toHaveBeenCalled();
  });

  it('timings purge after the retention window', async () => {
    await handleReviewAlert(env, all(new Recorder()), held(), logger, MONDAY_10_UTC);
    expect(await purgeExpiredReviewAlerts(db, MONDAY_10_UTC + REVIEW_ALERT_RETENTION_MS - 1)).toBe(0);
    expect(await purgeExpiredReviewAlerts(db, MONDAY_10_UTC + REVIEW_ALERT_RETENTION_MS + 1)).toBe(1);
  });
});

describe('internal routes for admin-api', () => {
  let db: ReturnType<typeof createSqliteD1>;
  let env: any;
  const call = (method: string, path: string, body?: unknown) =>
    handleReviewAlertsInternal(new Request(`https://processor.internal${path}`, { method, ...(body ? { body: JSON.stringify(body) } : {}) }), new URL(`https://processor.internal${path}`), env, logger);

  beforeEach(() => {
    db = createSqliteD1();
    env = { NOTIFICATIONS_DB: db, REVIEW_ALERTS_QUEUE: { send: jest.fn() } };
    db.raw.prepare("INSERT INTO push_devices (install_id, user_id, app, platform, provider, token, created_at, updated_at) VALUES ('install-admin-1', 'staff1', 'admin', 'ios', 'apns', 'abcdef0123456789', 1, 2)").run();
    db.raw.prepare("INSERT INTO push_devices (install_id, user_id, app, platform, provider, token, created_at, updated_at) VALUES ('install-other-1', 'other', 'admin', 'ios', 'apns', 'zzz', 1, 2)").run();
  });

  it('lists a user’s devices with token hints only', async () => {
    const res = await call('GET', '/internal/push-devices?userId=staff1');
    const body = (await res.json()) as any;
    expect(body.devices).toEqual([expect.objectContaining({ installId: 'install-admin-1', app: 'admin', tokenHint: '…456789' })]);
    expect(JSON.stringify(body)).not.toContain('abcdef0123456789');
  });

  it('signs out one device of that user only', async () => {
    expect((await call('DELETE', '/internal/push-devices/install-other-1?userId=staff1')).status).toBe(404);
    expect((await call('DELETE', '/internal/push-devices/install-admin-1?userId=staff1')).status).toBe(200);
    expect(db.raw.prepare('SELECT install_id FROM push_devices').all()).toEqual([{ install_id: 'install-other-1' }]);
  });

  it('queues reviewer events but never an outside escalation', async () => {
    expect((await call('POST', '/internal/review-alerts/events', { event: 'claimed', reviewId: 'rev-1', userId: 'u', at: 1 })).status).toBe(202);
    expect((await call('POST', '/internal/review-alerts/events', { event: 'escalate', reviewId: 'rev-1', step: 1, at: 1 })).status).toBe(400);
    expect(env.REVIEW_ALERTS_QUEUE.send).toHaveBeenCalledTimes(1);
  });

  it('daily timings: median and p90 from held', async () => {
    const now = Date.now();
    const ins = db.raw.prepare("INSERT INTO review_alerts (review_id, reason, held_at, alerted_at, opened_at, claimed_at, decided_at) VALUES (?, 'nsfw', ?, ?, ?, ?, ?)");
    // One item held 10 s before its alert and decided after 300 s; another alerted after 20 s
    const startOfDay = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate());
    const held = Math.max(now - 60000, startOfDay);
    ins.run('a', held, held + 10000, held + 30000, held + 40000, held + 300000);
    ins.run('b', held, held + 20000, null, null, null);
    const body = (await (await call('GET', '/internal/review-alerts/stats?days=1')).json()) as any;
    expect(body.days).toHaveLength(1);
    expect(body.days[0]).toMatchObject({ held: 2, decided: 1, toAlert: { p50: 10, p90: 20 }, toOpen: { p50: 30, p90: 30 }, toClaim: { p50: 40, p90: 40 } });
  });
});
