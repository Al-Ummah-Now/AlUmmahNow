import type { Operations } from '@/lib/api/admin-notifications.generated';

export type NotificationPage = Operations['listAdminNotifications']['response']['result'];
export type NotificationItem = NotificationPage['items'][number];
export type NotificationCategory = NotificationItem['category'];

export function mergeNotificationPages(current: NotificationItem[], next: NotificationItem[]): NotificationItem[] {
  return [...new Map([...current, ...next].map((item) => [item.id, item])).values()].sort((a, b) => b.id - a.id);
}
