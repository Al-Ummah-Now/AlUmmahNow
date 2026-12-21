import { requireTab } from '@/lib/area-access';
import { StatusWebhooks } from '../StatusSubscriptions';
import { loadSubscriptions } from '../load';

export const dynamic = 'force-dynamic';

/** Status › Webhooks: the addresses every update is posted to. */
export default async function StatusWebhooksPage() {
  if (!(await requireTab('/status', 'webhooks'))) return null;
  const { subs, failed } = await loadSubscriptions();
  return subs ? <StatusWebhooks data={subs} /> : failed;
}
