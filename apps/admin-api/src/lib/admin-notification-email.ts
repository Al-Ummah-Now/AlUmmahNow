import { formatInteger } from '@al-ummah/shared-types';
import { brandOfEnv, type Brand } from '@al-ummah/tenancy';
import type { AdminBindings } from '../base/types';
import { allowedNotificationCategories, type NotificationCategory } from './admin-notifications';
import { sendContactEmail } from './contact-email';
import { renderEmail } from './email/layout';
import { readAlertRecipientsState } from './alert-recipients';
import { logger } from './logger';

interface Preference { category: NotificationCategory; enabled: number; locale: string }

export async function notificationEmailPreferences(env: AdminBindings, userId: string, email?: string) {
  const [saved, costs, recipients] = await Promise.all([
    env.REPORTS_DB.prepare('SELECT category, enabled, locale FROM admin_notification_email WHERE user_id = ? ORDER BY rowid DESC')
      .bind(userId).all<Preference>(),
    env.COSTS_DB?.prepare("SELECT kind, locale FROM cost_alert_subscriptions WHERE user_id = ? AND kind IN ('budget', 'spike')")
      .bind(userId).all<{ kind: string; locale: string }>().catch(() => undefined),
    readAlertRecipientsState(env.REPORTS_DB, brandOfEnv(env).email.support).then((s) => s.recipients),
  ]);
  // Platform settings → Alert recipients (#1433): a staff address listed for a kind gets that category's email
  // until the admin chooses otherwise here (the old ERRORS_ALERT_TO / CONTACT_INBOX routing, still staff only)
  const listed = (list: string[]) => !!email && list.includes(email.trim().toLowerCase());
  const byCategory = new Map(saved.results?.map((row) => [row.category, row]));
  const legacyCosts = new Set(costs?.results?.map((row) => row.kind));
  const legacyErrors = env.ENVIRONMENT === 'production' && listed(recipients.errors);
  const legacyContact = listed(recipients.contact);
  const listedCosts = listed(recipients.cost);
  const [latest] = saved.results ?? [];
  return {
    locale: (latest?.locale ?? costs?.results?.[0]?.locale) === 'ar' ? 'ar' as const : 'en' as const,
    enabled: (category: NotificationCategory, costKind?: string, legacyApproval = true): boolean => {
      if (category === 'releases') return false;
      const preference = byCategory.get(category);
      if (category === 'approvals' && !legacyApproval) return false;
      if (preference) return Boolean(preference.enabled);
      if (category === 'costs') return listedCosts || (costKind ? legacyCosts.has(costKind) : legacyCosts.size > 0);
      return (category === 'errors' && legacyErrors) || (category === 'contact' && legacyContact) || category === 'approvals';
    },
  };
}

const COPY = {
  en: {
    title: 'Admin notifications',
    open: 'Open notifications',
    reason: 'You enabled email for these notifications in the admin.',
    costs: 'Cost alerts', errors: 'Errors', contact: 'Contact messages', reports: 'Reports', approvals: 'Approvals', tiers: 'Tier requests', releases: 'Release notes',
  },
  ar: {
    title: 'إشعارات الإدارة',
    open: 'افتح الإشعارات',
    reason: 'فعّلت البريد الإلكتروني لهذه الإشعارات في لوحة الإدارة.',
    costs: 'تنبيهات التكاليف', errors: 'الأخطاء', contact: 'رسائل التواصل', reports: 'البلاغات', approvals: 'الموافقات', tiers: 'طلبات الترقية', releases: 'ملاحظات الإصدار',
  },
};

export function renderHourlyNotifications(input: { brand: Brand; locale: 'en' | 'ar'; counts: Map<NotificationCategory, number>; adminUrl?: string }) {
  const { brand, locale, counts } = input;
  const copy = COPY[locale];
  return renderEmail({
    brand,
    locale,
    subject: copy.title,
    heading: copy.title,
    preheader: copy.title,
    reason: copy.reason,
    blocks: [{ kind: 'facts', rows: [...counts].map(([category, count]) => [copy[category], formatInteger(locale, count)]) }],
    ...(input.adminUrl ? { cta: { label: copy.open, url: `${input.adminUrl.replace(/\/$/, '')}/notifications` } } : {}),
  });
}

export async function sendHourlyAdminNotifications(env: AdminBindings, tick: number) {
  const end = Math.floor(tick / 3_600_000) * 3_600_000;
  const startAt = new Date(end - 3_600_000).toISOString();
  const endAt = new Date(end).toISOString();
  const db = env.REPORTS_DB;
  const [{ results: staff }, { results: events }] = await Promise.all([
    db.prepare('SELECT user_id, email, role FROM admin_staff WHERE active = 1 AND email IS NOT NULL')
      .all<{ user_id: string; email: string; role: string }>(),
    db.prepare(`SELECT category, recipient, legacy_email AS legacyEmail, COUNT(*) AS count,
      CASE WHEN event_key LIKE 'ops-cost:spike:%' THEN 'spike' ELSE 'budget' END AS costKind
      FROM admin_notifications WHERE category <> 'releases' AND created_at >= ? AND created_at < ?
      GROUP BY category, recipient, legacy_email, costKind`)
      .bind(startAt, endAt).all<{ category: NotificationCategory; recipient: string | null; count: number; legacyEmail: number; costKind: string }>(),
  ]);
  if (!events?.length) return;
  for (const user of staff ?? []) {
    try {
      const allowed = new Set(allowedNotificationCategories([user.role]));
      const eligible = events.filter((event) => allowed.has(event.category) && (!event.recipient || event.recipient === user.user_id));
      if (!eligible.length) continue;
      const preferences = await notificationEmailPreferences(env, user.user_id, user.email);
      const counts = new Map<NotificationCategory, number>();
      for (const event of eligible) {
        if (!preferences.enabled(event.category, event.costKind, Boolean(event.legacyEmail))) continue;
        counts.set(event.category, (counts.get(event.category) ?? 0) + event.count);
      }
      if (!counts.size) continue;
      const locale = preferences.locale;
      const message = renderHourlyNotifications({ brand: brandOfEnv(env), locale, counts, adminUrl: env.ADMIN_WEB_URL });
      const result = await sendContactEmail(env, { to: user.email, ...message }, {
        idempotencyKey: `admin-notifications-${end}-${user.user_id}`,
      });
      if (result.status === 'failed') logger.error('[AdminNotifications] Hourly email failed', { userId: user.user_id, error: result.error });
    } catch (error) {
      logger.error('[AdminNotifications] Hourly email failed', { userId: user.user_id, error: String(error) });
    }
  }
}
