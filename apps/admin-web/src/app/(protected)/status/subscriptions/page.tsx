import { requireTab } from '@/lib/area-access';
import { StatusSubscribers } from '../StatusSubscriptions';
import { loadSubscriptions } from '../load';

export const dynamic = 'force-dynamic';

/** Status › Subscribers: who gets the updates by email, what was sent, and one address's removal on request. */
export default async function StatusSubscribersPage() {
  if (!(await requireTab('/status', 'subscriptions'))) return null;
  const { subs, failed } = await loadSubscriptions();
  return subs ? <StatusSubscribers data={subs} /> : failed;
}
