'use server';

import { fetchAdmin, toResult } from './request';
import { OPERATIONS, type Operations } from './admin-notifications.generated';
import type { NotificationCategory, NotificationPage } from '@/lib/admin-notifications/model';

export async function readNotifications(before?: number) {
  const { path } = OPERATIONS.listAdminNotifications;
  return toResult(() => fetchAdmin<NotificationPage>(`${path}${before ? `?before=${before}` : ''}`));
}

export async function setNotificationsRead(change: Operations['setAdminNotificationsRead']['body']) {
  const { method, path } = OPERATIONS.setAdminNotificationsRead;
  return toResult(() => fetchAdmin<Operations['setAdminNotificationsRead']['response']['result']>(path, {
    method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(change),
  }));
}

export async function saveNotificationEmail(category: NotificationCategory, enabled: boolean, locale: 'en' | 'ar') {
  const { method, path } = OPERATIONS.setAdminNotificationEmail;
  const body = { category, enabled, locale } satisfies Operations['setAdminNotificationEmail']['body'];
  return toResult(() => fetchAdmin<Operations['setAdminNotificationEmail']['response']['result']>(path, {
    method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }));
}
