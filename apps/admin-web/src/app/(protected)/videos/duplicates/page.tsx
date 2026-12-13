import { notFound } from 'next/navigation';
import { getContentPermissions } from '@/lib/api/content';
import { listFeatures } from '@/lib/api/features';
import { VersionReloadRequest } from '@/components/VersionReloadRequest';
import { DuplicateAdminBoard } from './DuplicateAdminBoard';

export const dynamic = 'force-dynamic';

export default async function VideosDuplicatesPage() {
  const [{ items, needsReload }, permissions] = await Promise.all([listFeatures(), getContentPermissions()]);
  if (!items.some((item) => item.key === 'duplicates' && item.effective && item.ready) ||
    !permissions.includes('videos:manage')) notFound();
  return (
    <>
      {needsReload && <VersionReloadRequest />}
      <DuplicateAdminBoard canDelete={permissions.includes('content:delete')} />
    </>
  );
}
