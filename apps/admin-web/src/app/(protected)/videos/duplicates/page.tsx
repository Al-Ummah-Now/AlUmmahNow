import { notFound } from 'next/navigation';
import { getContentPermissions } from '@/lib/api/content';
import { listFeatures } from '@/lib/api/features';
import { DuplicateAdminBoard } from './DuplicateAdminBoard';

export const dynamic = 'force-dynamic';

export default async function VideosDuplicatesPage() {
  const [features, permissions] = await Promise.all([listFeatures(), getContentPermissions()]);
  if (!features.some((item) => item.key === 'duplicates' && item.effective && item.ready) ||
    !permissions.includes('videos:manage')) notFound();
  return <DuplicateAdminBoard canDelete={permissions.includes('content:delete')} />;
}
