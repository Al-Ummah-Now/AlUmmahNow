import { notFound } from 'next/navigation';
import type { AdminShortsJobDetail, AdminShortsJobKind } from '@al-ummah/shared-types';
import { getContentPermissions } from '@/lib/api/content';
import { getShortsJob } from '@/lib/api/shorts-jobs';
import { AdminApiError } from '@/lib/api/errors';
import type { AdminContentPermission } from '@/lib/api/content-types';
import { getI18n } from '@/i18n/server';
import { requireTab } from '@/lib/area-access';
import { ErrorAlert } from '@/components/ui';
import { BackLink, PageHeader } from '@/components/content/parts';
import { logger } from '@/lib/logger';
import { ShortsJobDetailView } from '@/components/content/shorts-jobs';

const JOB_ID = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * One Short suggestion run or Shorts export (Operations › Shorts jobs): its state and reason, what
 * it read and made, its timings and cost, the current attempt's log (earlier attempts behind a
 * dialog), and Retry / Cancel for creators:manage. An unknown id is a 404.
 */
export async function ShortsJobPage({ kind, id }: { kind: AdminShortsJobKind; id: string }) {
  if (!(await requireTab('/operations', 'shorts-jobs'))) return null;
  if (!JOB_ID.test(id)) notFound();
  const { t, locale } = await getI18n();
  let detail: AdminShortsJobDetail | null = null;
  let permissions: AdminContentPermission[] = [];
  try {
    [detail, permissions] = await Promise.all([getShortsJob(kind, id), getContentPermissions()]);
  } catch (e) {
    if (e instanceof AdminApiError && e.status === 404) notFound();
    logger.error('[shorts-jobs] Job failed to load', { kind, id, error: e instanceof Error ? e.message : String(e) });
  }
  const title = t(kind === 'suggest' ? 'shortsJobs.detail.runTitle' : 'shortsJobs.detail.extractTitle');
  return (
    <div>
      <BackLink href={`/operations/shorts-jobs?kind=${kind}`} defaults={{ kind: 'suggest' }} label={t('shortsJobs.back')} testId="shorts-job-back" />
      <PageHeader locale={locale} title={title} subtitle={t('shortsJobs.detail.subtitle')} t={t} inArea />
      {!detail && <ErrorAlert testId="shorts-job-error">{t('content.loadFailed')}</ErrorAlert>}
      {detail && <ShortsJobDetailView detail={detail} canManage={permissions.includes('creators:manage')} />}
    </div>
  );
}
