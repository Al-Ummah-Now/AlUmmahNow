import type { AdminContentPermission, AdminUploadsPage } from '@al-ummah/shared-types';
import { getUploads } from '@/lib/api/admin';
import { getContentPermissions } from '@/lib/api/content';
import { requireTab } from '@/lib/area-access';
import { getI18n } from '@/i18n/server';
import { ErrorAlert, cardClass } from '@/components/ui';
import { HelpCard } from '@/components/help/HelpCard';
import { LiveRefresh } from '@/components/LiveRefresh';
import { TablePager } from '@/components/list/TablePager';
import { pickParams } from '@/components/content/query';
import { tablePageSize } from '@/lib/list/page-size-server';
import { logger } from '@/lib/logger';
import { UploadsTable } from './UploadsTable';

export const dynamic = 'force-dynamic';

/**
 * Media pipeline › Uploads (docs/media-delivery/SLOW-UPLOADS.md): every upload that goes on now or ended in the last
 * 14 days, the one that moved last first: how far it came, how fast, how often it was interrupted, its app, and why it stopped.
 */
export default async function UploadsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  if (!(await requireTab('/media', 'uploads'))) return null;
  const { t } = await getI18n();
  const sp = await searchParams;
  const cursor = pickParams(sp, { cursor: 'text' }).cursor?.slice(0, 200);
  const pageSize = await tablePageSize('uploads', sp);
  let data: AdminUploadsPage | null = null;
  let permissions: AdminContentPermission[] = [];
  try {
    [data, permissions] = await Promise.all([getUploads({ limit: pageSize, cursor }), getContentPermissions()]);
  } catch (error) {
    logger.error('[media] Failed to load the uploads', { error: error instanceof Error ? error.message : String(error) });
  }
  return (
    <HelpCard help="media.uploads" aria-labelledby="uploads-heading" data-testid="uploads">
      <LiveRefresh topics={['uploads', 'jobs']} />
      <h2 id="uploads-heading" className="text-xl font-semibold text-fg">{t('mediaUploads.title')}</h2>
      <p className="mt-1 mb-4 max-w-3xl text-sm text-fg-muted">{t('mediaUploads.subtitle')}</p>
      {!data ? (
        <ErrorAlert testId="uploads-error">{t('mediaUploads.loadFailed')}</ErrorAlert>
      ) : data.items.length === 0 ? (
        <div data-help-exempt="an empty state: its text says there is nothing to show" className={`${cardClass} text-center text-fg-muted`} data-testid="uploads-empty">{t('mediaUploads.empty')}</div>
      ) : (
        <UploadsTable items={data.items} permissions={permissions} />
      )}
      {data && <TablePager table="uploads" position={{ kind: 'cursor', cursor: cursor ?? null, nextCursor: data.nextCursor }} pageSize={pageSize} shown={data.items.length} testId="uploads-pager" />}
    </HelpCard>
  );
}
