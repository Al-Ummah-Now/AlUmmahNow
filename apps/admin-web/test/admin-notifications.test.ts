import { it } from 'node:test';
import assert from 'node:assert/strict';
import { mergeNotificationPages, type NotificationItem } from '../src/lib/admin-notifications/model';
import { topCostLines } from '../src/app/(protected)/costs/model';

it('merges cursor pages in newest-first order and takes the latest read state', () => {
  const item = (id: number, isRead = false): NotificationItem => ({
    id, category: 'reports', detail: null, href: '/moderation', createdAt: '2026-12-05T00:00:00Z', isRead,
  });
  assert.deepEqual(mergeNotificationPages([item(3), item(2)], [item(1), item(2, true)]), [item(3), item(2, true), item(1)]);
});

it('ranks the top three positive month-to-date costs without changing the Costs data', () => {
  const products = (['bunny', 'containers', 'workers', 'kv', 'r2'] as const)
    .map((product, index) => ({ product, mtd: [5, 162, 15, 0, 3][index], projected: 0, last7: 0, prev7: 0 }));
  assert.deepEqual(topCostLines(products).map(({ product }) => product), ['containers', 'workers', 'bunny']);
  assert.equal(products[0].product, 'bunny');
});
