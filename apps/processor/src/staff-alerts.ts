/**
 * Admin app alerts about the queues other than video review (shared-types staff-alerts.ts).
 *
 *   POST /internal/staff-alerts  { kind, userId } → StaffAlertResult   (X-API-Key = INTERNAL_API_KEY)
 *
 * admin-api decides who and when (their switch, their role, one per kind per hour). This only finds the person's
 * Admin app installs, writes the fixed sentence in each device's language and sends it.
 */
import { STAFF_ALERT_PATHS, isStaffAlertRequest, staffAlertText, type StaffAlertKind, type StaffAlertResult } from '@al-ummah/shared-types';
import type { Logger } from '@al-ummah/logger';
import type { D1Database } from './types';
import type { PushProviders, StaffNotice } from './push/provider';
import { sendToAdminDevices } from './review-alerts/consumer';

const HOUR_S = 3600;
/** The site being down is news for an hour; the rest still waits in the morning. */
const TTL_SECONDS: Readonly<Record<StaffAlertKind, number>> = { overdue_reports: 12 * HOUR_S, site_down: HOUR_S, costs: 24 * HOUR_S, approvals: 12 * HOUR_S };

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

export const staffNotice = (kind: StaffAlertKind, locale: string | null): StaffNotice => ({
  alert: kind,
  ...staffAlertText(kind, locale),
  actionUrl: STAFF_ALERT_PATHS[kind],
  urgent: kind === 'site_down',
  ttlSeconds: TTL_SECONDS[kind],
});

export async function handleStaffAlert(request: Request, env: { NOTIFICATIONS_DB?: D1Database }, providers: PushProviders, logger: Logger): Promise<Response> {
  if (request.method !== 'POST') return json({ error: 'Not found' }, 404);
  const body: unknown = await request.json().catch(() => null);
  if (!isStaffAlertRequest(body)) return json({ error: 'invalid_alert' }, 400);
  if (!env.NOTIFICATIONS_DB) return json({ error: 'NOTIFICATIONS_DB not bound' }, 503);
  const summary = await sendToAdminDevices(env.NOTIFICATIONS_DB, [body.userId], (target) => providers[target.provider].sendNotice(target, staffNotice(body.kind, target.locale)), logger);
  const result: StaffAlertResult = { devices: summary.devices, sent: summary.sent, failed: summary.failed - summary.pruned };
  return json(result);
}
