/** Every email this worker can send, in both languages, with made-up data. Used by brand-emails.test.ts. */
import { CREATOR_INVITE_SEED_COPY } from '@al-ummah/shared-types';
import { brandCopy, type Brand } from '@al-ummah/tenancy';
import { renderHourlyNotifications } from '../src/lib/admin-notification-email';
import { renderChannelInviteEmail } from '../src/lib/channel-invite-mail';
import { renderChannelMoveEmail } from '../src/lib/channel-move-mail';
import { renderAcknowledgement, renderInboxNotification, renderReply } from '../src/lib/contact-email';
import { renderCostEmail } from '../src/lib/cost-alert-mail';
import { renderInviteFromCopy } from '../src/lib/email/invite';
import { renderErrorAlert } from '../src/lib/errors-alerts';
import { renderSafetyEmail } from '../src/lib/moderation/safetyMail';
import { renderConfirmEmail as renderNewsletterConfirm, renderIssueEmail } from '../src/lib/newsletter';
import { renderRejectionEmail } from '../src/lib/review/rejection-mail';
import { renderConfirmEmail as renderStatusConfirm, renderIncidentEmail } from '../src/lib/status-notify';
import { renderTierChangeEmail } from '../src/lib/tier-change-mail';
import { renderTierRequestEmail } from '../src/lib/tier-request-mail';
import { renderWarningEmail } from '../src/lib/warning-mail';
import { renderWorkflowEmail } from '../src/lib/workflows/notify';

export interface SampleEmail {
  id: string;
  subject: string;
  html: string;
  text: string;
}

const EXPIRES = Date.UTC(2026, 10, 30);
const to = 'reader@example.com';

export function allEmails(brand: Brand, hosts: { web: string; admin: string; www: string; status: string }): SampleEmail[] {
  const out: SampleEmail[] = [];
  const add = (id: string, mail: { subject: string; html: string; text: string }) => out.push({ id, subject: mail.subject, html: mail.html, text: mail.text });
  const b = { brand, to };
  for (const locale of ['en', 'ar'] as const) {
    const l = (id: string) => `${id}.${locale}`;
    const web = { ...b, locale, name: 'Amina', origin: hosts.web };
    const message = { id: 'm1', name: 'Amina', email: 'amina@example.com', topic: 'general' as const, message: 'Hello', locale, page_url: null, user_id: null, created_at: '2026-11-14T12:00:00.000Z' };
    add(l('contact-ack'), renderAcknowledgement(message, { brand }));
    add(l('contact-reply'), renderReply(message, 'Thank you', { brand }));
    if (locale === 'en') {
      add(l('contact-inbox'), renderInboxNotification(message, { brand, to, adminUrl: hosts.admin }));
      const group = { id: 'eg_1', app: 'web', environment: 'production', kind: 'http', name: 'Error', message: 'x', culprit: null, route: '/x', occurrences: 3, users: 1, last_release: 'r1', first_seen: '2026-11-09T10:00:00.000Z' };
      for (const reason of ['new', 'spike'] as const) add(l(`error-${reason}`), renderErrorAlert(group as never, reason, { brand, to, adminUrl: hosts.admin }));
    }
    add(l('warning'), renderWarningEmail({ ...web, reasonCode: 'spam', count: 2 }));
    add(l('rejection'), renderRejectionEmail({ ...web, videoId: 'v1', title: 'Title', reasonCode: 'other' }));
    const change = { fromTierName: 'Viewer', fromTierNameAr: 'مشاهد', toTierName: 'Creator', toTierNameAr: 'صانع محتوى', toTier: null } as never as object;
    for (const reason of ['admin', 'subscription', 'request'] as const) add(l(`tier-change-${reason}`), renderTierChangeEmail({ ...web, change: { ...change, reason } as never }));
    for (const approved of [true, false]) add(l(`tier-request-${approved}`), renderTierRequestEmail({ ...web, approved, tierName: 'Creator', reason: 'Because', fromTierName: 'Viewer' }));
    const other = { name: 'Bilal', nameLocalized: {} };
    for (const [event, by] of [['offered', other], ['moved_in', other], ['moved_in', null], ['moved_out', other], ['moved_out', null]] as const) {
      const offer = event === 'offered' ? { id: 'off_1', expiresAt: '2026-12-01T12:00:00.000Z', keepContactEmail: true } : null;
      add(l(`move-${event}-${by ? 'owner' : 'team'}`), renderChannelMoveEmail({ ...web, mail: { event, recipientId: 'u1', channel: { id: 'ch_1', name: 'Channel', nameLocalized: {} }, other: by, reason: null, keptAsAdmin: false, offer } as never }));
    }
    add(
      l('channel-invite'),
      renderChannelInviteEmail({
        brand,
        locale,
        origin: hosts.web,
        mail: {
          inviteId: 'inv_1',
          to,
          role: 'admin',
          expiresAt: '2026-12-01T12:00:00.000Z',
          channel: { id: 'ch_1', name: 'Channel', nameLocalized: { en: 'Channel', ar: 'قناة' } },
          inviter: { name: 'Bilal', nameLocalized: { en: 'Bilal', ar: 'بلال' } },
        },
      }),
    );
    const base = { month: '2026-11', mtd: 320, cap: 400, projected: 420 };
    const costs: Record<string, unknown> = {
      budget: { type: 'budget', level: 0.8, ...base },
      projected: { type: 'projected', ...base },
      spike: { type: 'spike', env: 'qa', resource: true, name: 'videos-qa', day: '2026-11-14', cost: 9.5, baseline: 1.25 },
      allowance: { type: 'allowance', basis: 'use', meter: 'd1_rows_read', month: '2026-11', share: 0.8, used: 8, included: 10, projectedCost: 1 },
      allowanceAccount: { type: 'allowance', basis: 'projection', meter: 'd1_rows_read', month: '2026-11', share: 0.5, used: 5, included: 10, projectedCost: 1, account: true },
      capacity: { type: 'capacity', metric: 'storage_days_to_70', env: 'qa', name: 'db', value: 7, threshold: 60 },
      digest: { type: 'digest', week: '2026-11-16', mtd: 120, cap: 400, projected: 310, lastWeek: 50, weekBefore: 40, products: [{ product: 'bunny', mtd: 60 }], envs: { production: 80 }, movers: [], openAlerts: 1 },
    };
    for (const [id, payload] of Object.entries(costs)) add(l(`cost-${id}`), renderCostEmail({ ...b, locale, payload: payload as never, adminUrl: hosts.admin }));
    for (const topic of ['report', 'record', 'retention', 'case'] as const) add(l(`safety-${topic}`), renderSafetyEmail({ ...b, locale, topic, path: '/x', adminUrl: hosts.admin }));
    const issue = { subject_en: 'News', subject_ar: 'أخبار', body_en: 'Hello', body_ar: 'أهلًا' };
    add(l('newsletter-confirm'), renderNewsletterConfirm({ ...b, locale, token: 'tok', site: hosts.www }));
    add(l('newsletter-issue'), renderIssueEmail({ ...b, locale, issue, unsubscribeToken: 'tok', site: hosts.www }));
    const incident = { id: 'i1', kind: 'maintenance', title_en: 'Upgrade', title_ar: 'ترقية', status: 'scheduled', impact: 'maintenance', components: '["uploads"]', starts_at: '2026-11-20T02:00:00.000Z', ends_at: '2026-11-20T03:00:00.000Z', resolved_at: null, deleted_at: null };
    const update = { id: 'u1', incident_id: 'i1', status: 'scheduled', body_en: 'Uploads pause.', body_ar: 'يتوقف الرفع.', created_at: '2026-11-14T12:00:00.000Z' };
    add(l('status-incident'), renderIncidentEmail({ ...b, locale, token: 'tok', base: hosts.status, incident, update } as never));
    add(l('status-confirm'), renderStatusConfirm({ ...b, locale, token: 'tok', base: hosts.status }));
    const request = { id: 'wfr_1', title: { en: 'A change', ar: 'تغيير' }, fields: [], reason: 'Why', expiresAt: '2026-11-30T12:00:00.000Z', status: 'pending', approvalsNeeded: 2, approvalsCount: 1, steps: [] };
    for (const event of ['proposed', 'approved', 'rejected', 'withdrawn'] as const) add(l(`workflow-${event}`), renderWorkflowEmail({ ...b, locale, event, request: request as never, actorName: 'Amina', names: new Map(), adminUrl: hosts.admin }));
    add(l('admin-hourly'), renderHourlyNotifications({ brand, locale, counts: new Map([['errors', 2]]), adminUrl: hosts.admin }));
    const video = { title: 'A video', channel: 'Channel', imageUrl: `${hosts.web}/og/v/v1.jpg`, urls: { en: `${hosts.web}/en/video/v1`, ar: `${hosts.web}/ar/video/v1` } };
    const invite = { email: to, link: `${hosts.web}/${locale}`, expiresAt: EXPIRES, note: 'Welcome', locale, video };
    for (const name of ['Amina', null]) add(l(`invite-${name ?? 'noname'}`), renderInviteFromCopy(brandCopy(CREATOR_INVITE_SEED_COPY[locale], brand, locale), { ...invite, name, brand, channels: name ? [{ name: 'Channel', action: 'created' }] : [] }));
  }
  return out;
}
