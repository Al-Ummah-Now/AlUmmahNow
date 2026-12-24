/**
 * Push alerts of the staff Admin app about the queues other than video review (review-alerts.ts has those).
 *
 * admin-api decides who is told and when (lib/admin-push-alerts.ts); the processor owns the devices and sends
 * (POST /internal/staff-alerts). Each kind is a switch a person turns on for themselves; none is on by default.
 *
 * Privacy: the text is one of the fixed sentences below. No names, titles, amounts or counts.
 *
 * Pure: no Workers runtime.
 */
import type { ReviewPushKind } from './review-alerts';

export const STAFF_ALERT_KINDS = ['overdue_reports', 'site_down', 'costs', 'approvals'] as const;
export type StaffAlertKind = (typeof STAFF_ALERT_KINDS)[number];

/** A report nobody has settled this long after it came in is overdue. */
export const REPORT_OVERDUE_HOURS = 24;

/** What admin-api asks the processor to send: one kind to one person's Admin app installs. */
export interface StaffAlertRequest {
  kind: StaffAlertKind;
  userId: string;
}

/** What came of it. */
export interface StaffAlertResult {
  devices: number;
  sent: number;
  /** Devices that did not take it now but may later (the push service was busy or down). */
  failed: number;
}

export function isStaffAlertRequest(value: unknown): value is StaffAlertRequest {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (STAFF_ALERT_KINDS as readonly unknown[]).includes(v.kind) && typeof v.userId === 'string' && /^[A-Za-z0-9_:.@-]{1,128}$/.test(v.userId);
}

/** Every alert a staff member can turn on in the Admin app. */
export type AdminPushKind = StaffAlertKind | ReviewPushKind;

/** The collapse id and tag of a kind: one notification per kind on a device. */
export const staffAlertTag = (kind: AdminPushKind): string => `staff-${kind}`;

/** The admin page an alert opens. */
export const STAFF_ALERT_PATHS: Readonly<Record<StaffAlertKind, string>> = {
  overdue_reports: '/moderation',
  site_down: '/status',
  costs: '/costs',
  approvals: '/approvals',
};

const TEXT: Record<'en' | 'ar', Record<StaffAlertKind, { title: string; body: string }>> = {
  en: {
    overdue_reports: { title: 'Reports', body: 'Reports have been waiting for more than a day.' },
    site_down: { title: 'Site status', body: 'A part of the site is not working.' },
    costs: { title: 'Costs', body: 'This month is heading over budget.' },
    approvals: { title: 'Approvals', body: 'Something is waiting for your approval.' },
  },
  ar: {
    overdue_reports: { title: 'البلاغات', body: 'بلاغات تنتظر منذ أكثر من يوم.' },
    site_down: { title: 'حالة الموقع', body: 'جزء من الموقع لا يعمل.' },
    costs: { title: 'التكاليف', body: 'تتجه تكاليف هذا الشهر إلى تجاوز الميزانية.' },
    approvals: { title: 'الموافقات', body: 'هناك ما ينتظر موافقتك.' },
  },
};

/** The notification's text in the device's language. */
export function staffAlertText(kind: StaffAlertKind, locale: string | null | undefined): { title: string; body: string } {
  return TEXT[(locale ?? '').toLowerCase().startsWith('ar') ? 'ar' : 'en'][kind];
}
