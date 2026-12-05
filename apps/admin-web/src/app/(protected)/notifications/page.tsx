import { redirect } from 'next/navigation';
import { AdminNotifications } from '@/components/shell/AdminNotifications';
import { readNotifications } from '@/lib/api/admin-notifications';
import { requireAdminRole } from '@/lib/auth';
import { isReviewOnly, REVIEW_ONLY_HOME } from '@/lib/roles';

export default async function NotificationsPage() {
  const session = await requireAdminRole();
  if (isReviewOnly(session.user.role)) redirect(REVIEW_ONLY_HOME);
  const initial = await readNotifications();
  return <AdminNotifications full initialPage={initial.ok ? initial.data : undefined} />;
}
