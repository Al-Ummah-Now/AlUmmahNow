import { publishAdminLive, type AdminLiveEnv } from '@al-ummah/shared-types';
import type { AdminBindings } from '../base/types';
import { hasModeratorRole, hasPermission } from './roles';
import { logger } from './logger';

export const notificationCategories = ['costs', 'errors', 'contact', 'reports', 'approvals', 'tiers', 'releases'] as const;
export type NotificationCategory = (typeof notificationCategories)[number];

export function allowedNotificationCategories(roles: readonly string[]): NotificationCategory[] {
  return notificationCategories.filter((category) => {
    switch (category) {
      case 'costs': return hasPermission(roles, 'ops:read');
      case 'errors': return hasPermission(roles, 'errors:read');
      case 'releases': return hasPermission(roles, 'settings:manage');
      case 'contact': return hasPermission(roles, 'contact:read');
      case 'reports':
      case 'approvals':
      case 'tiers': return hasModeratorRole(roles);
    }
  });
}

export interface NotificationInput {
  key: string;
  category: NotificationCategory;
  detail?: string;
  href: string;
  recipient?: string;
  legacyEmail?: boolean;
}

export async function publishNotificationChange(env: AdminLiveEnv) {
  await publishAdminLive(env, 'notifications', { kind: 'changed', key: 'changed' });
}

export async function addAdminNotifications(env: Pick<AdminBindings, 'REPORTS_DB'> & AdminLiveEnv, items: NotificationInput[], now = new Date()) {
  if (!items.length) return;
  try {
    const results = await env.REPORTS_DB.batch(items.map((item) => env.REPORTS_DB.prepare(
      'INSERT OR IGNORE INTO admin_notifications (event_key, category, detail, href, recipient, legacy_email, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).bind(item.key, item.category, item.detail ?? null, item.href, item.recipient ?? null, Number(item.legacyEmail ?? false), now.toISOString())));
    if (results.some(({ meta }) => Number((meta as { changes?: number } | undefined)?.changes) > 0)) await publishNotificationChange(env);
  } catch (error) {
    logger.error('[AdminNotifications] Could not store notifications', { error: String(error) });
  }
}

export const notificationCutoff = (now = Date.now()) => new Date(now - 90 * 86_400_000).toISOString();

export async function purgeAdminNotifications(env: AdminBindings, now?: number) {
  await env.REPORTS_DB.prepare('DELETE FROM admin_notifications WHERE created_at < ?').bind(notificationCutoff(now)).run();
}

/** Tier requests are created in the shared Search database by api-videos. */
export async function collectTierNotifications(env: AdminBindings, now: Date) {
  if (!env.SEARCH_DB) return;
  const since = new Date(now.getTime() - 2 * 3_600_000).toISOString();
  const { results } = await env.SEARCH_DB.prepare(
    "SELECT id FROM tier_requests WHERE created_at >= ? ORDER BY created_at DESC LIMIT 100",
  ).bind(since).all<{ id: string }>();
  await addAdminNotifications(env, (results ?? []).map(({ id }) => ({
    key: `tier-request:${id}`, category: 'tiers', href: '/tier-requests',
  })), now);
}
