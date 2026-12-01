import { redirect } from 'next/navigation';
import { getAdminSession } from '@/lib/auth';
import { canManageMedia } from '@/lib/roles';

/** The tabs past Live are media:manage: a moderator who opens one (an old link) lands on Live, the tab they may read. */
export async function requireMediaManage() {
  const session = await getAdminSession();
  if (!canManageMedia(session?.user.role)) redirect('/delivery/live');
  return session;
}
